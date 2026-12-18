"use strict";

const childProcess = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const net = require("net");
const path = require("path");
const vscode = require("vscode");
const { LanguageClient, State, createClientPipeTransport, generateRandomPipeName } = require("vscode-languageclient/node");
const linkUnderline = require("./link-underline");
const fleetLib = require("./fleet");

// Written by the wiki's --lsp in its folder, naming the port it listens on.
const DISCOVERY = path.join(".tw-mcp", "lsp");
const DISCOVERY_GLOB = "**/.tw-mcp/lsp";
const WIKI_INFO = "tiddlywiki.info";
const DEFAULT_COMMAND = "tiddlywiki";
const WILDCARD_HOSTS = ["0.0.0.0", "::", ""];
// A server writing its file fires create and change; one reconnect answers both.
const RECONNECT_DELAY_MS = 300;

let client = null;
let target = null;
let reconnectTimer = null;
let output = null;
// The pipe to the wiki this window started, closed when a start fails so the process ends.
let launched = null;
let statusItem = null;
// The MCP server the wiki's LSP process says it is linked to, or null.
let mcpServer = null;
let previewPanel = null;
let previewBase = null;
// Set when the window closes or reloads, before the log channel is disposed.
let deactivated = false;
// Restarts run one at a time, so a burst of settings changes cannot leave an earlier client running.
let restarts = Promise.resolve();
let restartQueued = false;
// One client per running wiki, used when nothing names a single wiki for this window.
let fleet = null;
let fleetMode = false;
let fleetTimer = null;
// True while the user-level wiki stands in because no wiki runs.
let fallbackMode = false;

const STATUS_ICONS = { none: "$(circle-slash)", starting: "$(sync~spin)", running: "$(book)", stopped: "$(warning)" };
const STATUS_WORDS = { none: "no wiki", starting: "starting", running: "running", stopped: "not running" };

/**
 * Connects to a wiki started elsewhere with --lsp, over its socket.
 * @param {string} host - host
 * @param {number} port - port
 * @returns {Promise<{reader: object, writer: object}>} Transport
 */
function connect(host, port) {
	return new Promise(function(resolve, reject) {
		const socket = net.connect(port, host);
		socket.once("connect", function() {
			resolve({ reader: socket, writer: socket });
		});
		socket.once("error", reject);
	});
}

/**
 * Quotes an argument for the shell, which is what finds a command such as tiddlywiki.cmd on Windows.
 * @param {string} arg - argument
 * @returns {string} Quoted argument
 */
function quoteArg(arg) {
	if(/^[\w\-.:\\/=@+]+$/.test(arg)) {
		return arg;
	}
	return process.platform === "win32" ? '"' + arg + '"' : "'" + arg.replace(/'/g, "'\\''") + "'";
}

/**
 * Logs a line from the wiki process, unless a reload has closed the log.
 * @param {string} level - info, warn or error
 * @param {string} message - line
 * @returns {void}
 */
function logFromChild(level, message) {
	if(!deactivated) {
		output[level](message);
	}
}

/**
 * Logs each line a stream prints, without TiddlyWiki's terminal colours.
 * @param {object} stream - readable stream
 * @returns {void}
 */
function logLines(stream) {
	let pending = "";
	stream.on("data", function(chunk) {
		const lines = (pending + chunk.toString()).split(/\r?\n/);
		pending = lines.pop();
		lines.forEach(function(line) {
			logFromChild("info", line.replace(/\x1b\[[0-9;]*m/g, ""));
		});
	});
	stream.on("end", function() {
		if(pending) {
			logFromChild("info", pending.replace(/\x1b\[[0-9;]*m/g, ""));
		}
	});
}

/**
 * A server options function that starts the wiki as this window's child, connected back over a pipe it ends with.
 * @param {object} wiki - path, command and label
 * @returns {function(): Promise<{reader: object, writer: object}>} Server options
 */
function launch(wiki) {
	return async function() {
		const pipeName = generateRandomPipeName(),
			transport = await createClientPipeTransport(pipeName),
			commandLine = wiki.command + " " + quoteArg(wiki.path) + " --lsp " + quoteArg("pipe=" + pipeName) + (wiki.label ? " " + quoteArg("label=" + wiki.label) : "");
		output.info("Starting " + wiki.path + (wiki.label ? " @" + wiki.label : "") + ": " + commandLine);
		const child = childProcess.spawn(commandLine, { cwd: wiki.path, shell: true, windowsHide: true });
		logLines(child.stdout);
		logLines(child.stderr);
		let connected = false;
		const failed = new Promise(function(resolve, reject) {
			child.once("error", function(err) {
				logFromChild("error", "The wiki process failed: " + err.message);
				if(!connected) {
					reject(err);
				}
			});
			child.once("exit", function(code) {
				logFromChild(code === 0 ? "info" : "warn", "The wiki process ended (exit code " + code + ")");
				if(!connected) {
					reject(new Error("the wiki process ended with exit code " + code + " before it connected"));
				}
			});
		});
		const transports = await Promise.race([transport.onConnected(), failed]);
		connected = true;
		launched = transports;
		return { reader: transports[0], writer: transports[1] };
	};
}

/**
 * The port written in any settings scope, which wins over the discovery file.
 * @param {object} config - tiddlywiki.lsp configuration
 * @returns {(number|undefined)} Port
 */
function configuredPort(config) {
	const inspected = config.inspect("port");
	return inspected.workspaceFolderValue ?? inspected.workspaceValue ?? inspected.globalValue;
}

/**
 * A workspace folder whose tiddlywiki.info asks the editor to start its LSP process.
 * @param {object} folder - workspace folder
 * @returns {(object|null)} Wiki
 */
function readAutostart(folder) {
	const file = path.join(folder.uri.fsPath, WIKI_INFO);
	if(folder.uri.scheme !== "file" || !fs.existsSync(file)) {
		return null;
	}
	let info;
	try {
		info = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch(err) {
		if(!(err instanceof SyntaxError)) {
			throw err;
		}
		output.info("Skipping " + file + ": " + err.message);
		return null;
	}
	if(!info.lsp || info.lsp.autostart !== true) {
		return null;
	}
	const wikiPath = folder.uri.fsPath;
	return {
		path: wikiPath,
		command: info.lsp.command || DEFAULT_COMMAND,
		label: info.lsp.label || defaultLabel(wikiPath),
		includes: (info.includeWikis || []).map(function(entry) {
			return path.resolve(wikiPath, typeof entry === "string" ? entry : entry.path);
		})
	};
}

/**
 * The autostart wiki to run: a -server edition including another autostart wiki, else the first.
 * @returns {(object|null)} Wiki
 */
function autostartWiki() {
	const wikis = (vscode.workspace.workspaceFolders || []).map(readAutostart).filter(Boolean);
	return wikis.find(function(wiki) {
		return wikis.some(function(other) { return wiki.includes.includes(other.path); });
	}) || wikis[0] || null;
}

/**
 * The wiki the settings name: a workspace or folder value, or the user value, which is only a fallback.
 * @param {object} config - tiddlywiki.lsp configuration
 * @param {string} level - "workspace" or "user"
 * @returns {(object|null)} Wiki
 */
function settingsWiki(config, level) {
	const inspected = config.inspect("wiki"),
		setting = level === "user" ? inspected.globalValue : (inspected.workspaceFolderValue ?? inspected.workspaceValue);
	if(!setting) {
		return null;
	}
	const folders = vscode.workspace.workspaceFolders || [],
		firstFolder = folders[0] ? folders[0].uri.fsPath : null;
	// ${workspaceFolder} as in tasks.json, ${workspaceFolder:<name>} for a folder of a multi-root workspace.
	const wiki = setting.replace(/\$\{workspaceFolder(?::([^}]+))?\}/g, function(match, name) {
		const folder = name ? folders.find(function(candidate) { return candidate.name === name; }) : folders[0];
		return folder ? folder.uri.fsPath : match;
	});
	if(wiki.includes("${") || (!firstFolder && !path.isAbsolute(wiki))) {
		output.warn("Cannot resolve tiddlywiki.lsp.wiki: " + setting);
		return null;
	}
	const wikiPath = path.resolve(firstFolder || "", wiki);
	return {
		path: wikiPath,
		command: config.get("command") || DEFAULT_COMMAND,
		label: config.get("label") || defaultLabel(wikiPath),
		includes: []
	};
}

/**
 * The label a wiki's LSP gets when none is set, as the server names itself.
 * @param {string} wikiPath - wiki folder
 * @returns {string} Label
 */
function defaultLabel(wikiPath) {
	return "lsp-" + path.basename(wikiPath);
}

/**
 * Tells whether a process id is alive.
 * @param {number} pid - process id
 * @returns {boolean} True if the process exists
 */
function isAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch(err) {
		if(err.code === "ESRCH") {
			return false;
		}
		if(err.code === "EPERM") {
			return true;
		}
		throw err;
	}
}

/**
 * The data of a .tw-mcp/lsp file when a running server wrote it.
 * @param {string} file - path
 * @returns {(object|null)} Data
 */
function readDiscovery(file) {
	if(!fs.existsSync(file)) {
		return null;
	}
	const raw = fs.readFileSync(file, "utf8");
	if(!raw.trim()) {
		return null;
	}
	const data = JSON.parse(raw);
	return data.port && data.pid && isAlive(data.pid) ? data : null;
}

/**
 * The .tw-mcp/lsp file nearest a document, which names the wiki that files it.
 * @param {string} filePath - document path
 * @returns {(object|null)} File and data
 */
function discoveryAbove(filePath) {
	let dir = path.dirname(filePath);
	for(;;) {
		const file = path.join(dir, DISCOVERY),
			data = readDiscovery(file);
		if(data) {
			return { file: file, data: data };
		}
		const parent = path.dirname(dir);
		if(parent === dir) {
			return null;
		}
		dir = parent;
	}
}

/**
 * The .tw-mcp/lsp of the active or an open document's wiki, else the first in workspace folder order.
 * @returns {Promise<(object|null)>} File and data
 */
async function findDiscovery() {
	const editor = vscode.window.activeTextEditor,
		documents = (editor ? [editor.document] : []).concat(vscode.workspace.textDocuments);
	for(const document of documents) {
		if(document.uri.scheme === "file") {
			const found = discoveryAbove(document.uri.fsPath);
			if(found) {
				return found;
			}
		}
	}
	// Otherwise the first wiki in workspace folder order.
	const uris = await vscode.workspace.findFiles(DISCOVERY_GLOB, "**/node_modules/**", 50);
	uris.sort(function(a, b) {
		const folderA = vscode.workspace.getWorkspaceFolder(a),
			folderB = vscode.workspace.getWorkspaceFolder(b);
		return ((folderA ? folderA.index : 0) - (folderB ? folderB.index : 0)) || a.fsPath.localeCompare(b.fsPath);
	});
	for(const uri of uris) {
		const data = readDiscovery(uri.fsPath);
		if(data) {
			return { file: uri.fsPath, data: data };
		}
	}
	return null;
}

/**
 * What this window connects to: a settings port, an autostart or settings wiki, or a discovered --lsp server.
 * @returns {Promise<(object|null)>} Target
 */
async function resolveTarget() {
	const config = vscode.workspace.getConfiguration("tiddlywiki.lsp"),
		host = config.get("host"),
		port = configuredPort(config);
	if(port !== undefined) {
		return { host: host, port: port, source: "settings", file: null };
	}
	// The command comes from a file in the workspace, so only a trusted workspace may run it.
	const infoWiki = vscode.workspace.isTrusted ? autostartWiki() : null;
	if(infoWiki) {
		return { wiki: infoWiki, source: path.join(infoWiki.path, WIKI_INFO), file: null };
	}
	const configuredWiki = vscode.workspace.isTrusted ? settingsWiki(config, "workspace") : null;
	if(configuredWiki) {
		return { wiki: configuredWiki, source: "settings", file: null };
	}
	const found = await findDiscovery();
	if(found) {
		return {
			host: WILDCARD_HOSTS.includes(found.data.host) ? host : found.data.host,
			port: found.data.port,
			label: found.data.label || null,
			source: found.file,
			file: found.file
		};
	}
	return null;
}

/**
 * Builds the language client for a target, answering the given documents or the default ones.
 * @param {object} chosen - target with wiki, or host and port
 * @param {object[]} [selector] - document selector
 * @returns {object} Language client
 */
function buildClient(chosen, selector) {
	const config = vscode.workspace.getConfiguration("tiddlywiki.lsp");
	return new LanguageClient(
		"tiddlywiki.lsp",
		"TiddlyWiki LSP" + (selector ? " " + chosen.wiki.label : ""),
		chosen.wiki ? launch(chosen.wiki) : function() { return connect(chosen.host, chosen.port); },
		{
			// The language ids are the ones the tw5-syntax extension already
			// registers, so both extensions describe the same document rather
			// than competing for the .tid file type.
			documentSelector: selector || [
				{ scheme: "file", language: "tid" },
				{ scheme: "file", language: "tiddlywiki5" },
				// The server's read-only views; a view of JavaScript is left alone.
				{ scheme: "tiddlywiki", language: "tid" },
				// The older side of a diff, from VS Code's git or from GitLens: answered, never diagnosed.
				{ scheme: "git", language: "tid" },
				{ scheme: "gitlens", language: "tid" }
			],
			// The server sends only what these ask to show; a change restarts the client.
			initializationOptions: {
				semanticTokens: {
					colors: config.get("semanticColors"),
					italic: config.get("semanticItalic"),
					bold: config.get("semanticBold")
				}
			},
			outputChannel: output
		}
	);
}

/**
 * Shows the footer for the single LSP server this window uses and its linked MCP server.
 * @param {string} state - none, starting, running or stopped
 * @param {string} [problem] - message for the tooltip
 * @returns {void}
 */
function showStatus(state, problem) {
	const label = !target ? null : target.wiki ? target.wiki.label : (target.label || target.host + ":" + target.port),
		linked = state === "running" && mcpServer,
		tooltip = new vscode.MarkdownString();
	statusItem.text = STATUS_ICONS[state] + " " + (label || "TiddlyWiki LSP") +
		(linked ? " $(arrow-swap) " + (mcpServer.label || "MCP PID " + mcpServer.pid) : "");
	tooltip.appendMarkdown("**TiddlyWiki LSP**: ");
	tooltip.appendText(STATUS_WORDS[state] + (label ? " @" + label : ""));
	if(target) {
		tooltip.appendMarkdown("\n\n");
		tooltip.appendText(target.wiki ? "Wiki " + target.wiki.path + " (from " + target.source + ")" : "Connected to " + target.host + ":" + target.port + " (from " + target.source + ")");
	}
	if(state === "running") {
		tooltip.appendMarkdown("\n\n");
		tooltip.appendText(mcpServer ? "MCP server PID " + mcpServer.pid + (mcpServer.label ? " @" + mcpServer.label : "") + (mcpServer.browserPort ? ", browser on port " + mcpServer.browserPort : ", no browser") : "No MCP server linked");
	}
	if(problem) {
		tooltip.appendMarkdown("\n\n");
		tooltip.appendText(problem);
	}
	tooltip.appendMarkdown("\n\n_Click to show the log_");
	statusItem.tooltip = tooltip;
	statusItem.backgroundColor = state === "stopped" ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
	statusItem.show();
}

/**
 * Shows the footer for the fleet: every running wiki this window has a client for.
 * @returns {void}
 */
function showFleetStatus() {
	const entries = fleet.entries(),
		tooltip = new vscode.MarkdownString();
	setMcpServer(entries.map(function(entry) { return entry.mcpServer; }).find(function(server) { return server && server.browserPort; }) || null);
	statusItem.text = (entries.length ? STATUS_ICONS.running : STATUS_ICONS.none) + " " +
		(entries.length ? entries.map(function(entry) { return entry.wiki.label.replace(/^lsp-/, ""); }).join(" · ") : "TiddlyWiki LSP");
	tooltip.appendMarkdown("**TiddlyWiki LSP**: one server per running wiki");
	entries.forEach(function(entry) {
		tooltip.appendMarkdown("\n\n");
		tooltip.appendText(entry.wiki.label + " (" + entry.state + "): " + entry.wiki.path +
			(entry.mcpServer && entry.mcpServer.browserPort ? ", browser on port " + entry.mcpServer.browserPort : ""));
	});
	if(!entries.length) {
		tooltip.appendMarkdown("\n\nNo wiki running. Start one with `npm start` in its edition folder.");
	}
	tooltip.appendMarkdown("\n\n_Click to show the log_");
	statusItem.tooltip = tooltip;
	statusItem.backgroundColor = undefined;
	statusItem.show();
}

/**
 * The client for a document: the single client, else the fleet client whose wiki holds it, else the first.
 * @param {object} [uri] - document, default the active editor's
 * @returns {(object|null)} Client and its linked MCP server
 */
function clientFor(uri) {
	if(client) {
		return { client: client, mcpServer: mcpServer };
	}
	if(!fleetMode) {
		return null;
	}
	const document = uri || (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri),
		entry = fleet.entryFor(document) || fleet.entries()[0];
	return entry ? { client: entry.client, mcpServer: entry.mcpServer } : null;
}

/**
 * Starts the client for the resolved target, or the fleet when no target is configured or discovered.
 * @returns {Promise<void>}
 */
async function start() {
	let chosen = await resolveTarget();
	target = chosen;
	setMcpServer(null);
	// Launching wikis found in the workspace runs a command, which only a trusted workspace may do.
	if(!chosen && vscode.workspace.isTrusted) {
		fleetMode = true;
		await fleet.sync();
		const fallback = fleet.entries().length ? null : userFallback();
		if(!fallback) {
			if(!fleet.entries().length) {
				output.info("No wiki to start or connect to. Start a wiki with --mcp, add an lsp section to the wiki's tiddlywiki.info, set tiddlywiki.lsp.wiki, or start the wiki with --lsp.");
			}
			showFleetStatus();
			return;
		}
		fleetMode = false;
		fallbackMode = true;
		chosen = { wiki: fallback, source: "user settings, while no wiki runs", file: null };
		target = chosen;
	}
	if(!chosen) {
		output.info("No wiki to start or connect to. Add an lsp section to the wiki's tiddlywiki.info, set tiddlywiki.lsp.wiki, or start the wiki with --lsp.");
		showStatus("none");
		return;
	}
	client = buildClient(chosen);
	const started = client;
	started.onDidChangeState(function(event) {
		if(client === started) {
			showStatus(event.newState === State.Running ? "running" : event.newState === State.Starting ? "starting" : "stopped");
		}
	});
	started.onNotification("tiddlywiki/mcpServer", function(params) {
		if(client !== started) {
			return;
		}
		setMcpServer(params.server);
		if(started.isRunning()) {
			showStatus("running");
		}
	});
	showStatus("starting");
	if(!chosen.wiki) {
		output.info("Connecting to " + chosen.host + ":" + chosen.port + (chosen.label ? " @" + chosen.label : "") + " (from " + chosen.source + ")");
	}
	return client.start().then(undefined, function(err) {
		client = null;
		if(launched) {
			launched[1].dispose();
			launched = null;
		}
		output.error(err.message);
		showStatus("stopped", err.message);
		vscode.window.showWarningMessage(chosen.wiki ?
			"TiddlyWiki LSP: could not start the wiki in " + chosen.wiki.path + " (" + err.message + "). The TiddlyWiki LSP output shows its log." :
			"TiddlyWiki LSP: nothing listening on " + chosen.host + ":" + chosen.port +
			" (from " + chosen.source + "). Start the wiki with --lsp. (" + err.message + ")"
		);
	});
}

/**
 * Stops and starts again; a restart asked for while another waits is that same restart.
 * @returns {Promise<void>}
 */
function restart() {
	if(!restartQueued) {
		restartQueued = true;
		restarts = restarts.then(function() {
			restartQueued = false;
			return stop().then(start);
		}).then(undefined, function(err) {
			output.error("Restart failed: " + err.message);
		});
	}
	return restarts;
}

/**
 * Stops the single client and the fleet.
 * @returns {Promise<void>}
 */
function stop() {
	setMcpServer(null);
	// Clients the fleet started while the fallback ran are kept, so the restart that follows reuses them.
	const fleetStopped = fleetMode || deactivated ? fleet.stop() : Promise.resolve();
	fleetMode = false;
	fallbackMode = false;
	if(!client) {
		return fleetStopped;
	}
	const running = client;
	client = null;
	return Promise.all([fleetStopped, running.stop()]);
}

/**
 * Syncs the fleet with the running wikis shortly after a discovery file changes, once for a burst of events.
 * @returns {void}
 */
function fleetChanged() {
	if(!fleetMode && !fallbackMode) {
		return;
	}
	clearTimeout(fleetTimer);
	fleetTimer = setTimeout(async function() {
		await fleet.sync();
		const running = fleet.entries().length > 0;
		// A first wiki replaces the fallback; the last one stopping brings it back.
		if(fallbackMode ? running : (!running && userFallback())) {
			restart();
		} else if(fleetMode) {
			showFleetStatus();
		}
	}, RECONNECT_DELAY_MS);
}

/**
 * The user-level tiddlywiki.lsp.wiki, used only while no wiki runs in a trusted workspace.
 * @returns {(object|null)} Wiki
 */
function userFallback() {
	return vscode.workspace.isTrusted ? settingsWiki(vscode.workspace.getConfiguration("tiddlywiki.lsp"), "user") : null;
}

/**
 * Remembers the linked MCP server; the preview menu shows only while it serves a browser.
 * @param {(object|null)} server - linked server
 * @returns {void}
 */
function setMcpServer(server) {
	mcpServer = server;
	vscode.commands.executeCommand("setContext", "tiddlywiki.lsp.browser", !!(server && server.browserPort));
}

/**
 * The title field of a .tid file's header, which ends at the first blank line.
 * @param {string} text - file text
 * @returns {(string|null)} Title
 */
function titleOf(text) {
	for(const line of text.split(/\r?\n/)) {
		if(!line.trim()) {
			return null;
		}
		const match = /^title:\s*(.*)$/.exec(line);
		if(match) {
			return match[1].trim() || null;
		}
	}
	return null;
}

/**
 * Puts the undefined names of the wiki's .tid files into the Problems panel, as information.
 * @returns {Promise<void>}
 */
async function listUndefinedCalls() {
	const active = clientFor();
	if(!active || !active.client.isRunning()) {
		vscode.window.showWarningMessage("TiddlyWiki LSP is not running, so there is no wiki to check.");
		return;
	}
	const summary = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Listing undefined calls and widgets" }, function() {
		return active.client.sendRequest("tiddlywiki/undefinedCalls");
	}).then(null, function(err) {
		vscode.window.showErrorMessage("Listing undefined calls and widgets failed: " + err.message);
		return null;
	});
	if(summary) {
		vscode.commands.executeCommand("workbench.actions.view.problems");
		vscode.window.showInformationMessage("Found " + summary.undefinedCalls + " undefined calls and widgets in " + summary.files + " tiddler files.");
	}
}

/**
 * Opens the tiddler of a .tid file in its running wiki, beside the editor.
 * @param {object} [uri] - file, default the active editor
 * @returns {Promise<void>}
 */
async function previewInWiki(uri) {
	const target = uri || (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri);
	if(!target) {
		return;
	}
	const active = clientFor(target),
		port = active && active.mcpServer && active.mcpServer.browserPort;
	if(!port) {
		vscode.window.showWarningMessage("TiddlyWiki LSP: no MCP server with a browser is linked to this wiki. Start the wiki server, for example with npm start.");
		return;
	}
	const document = await vscode.workspace.openTextDocument(target),
		title = titleOf(document.getText());
	if(!title) {
		vscode.window.showWarningMessage("TiddlyWiki LSP: " + path.basename(target.fsPath) + " has no title field.");
		return;
	}
	// The server names the host it serves; an LSP from before tw-mcp 0.23.1 sends only the port.
	const base = active.mcpServer.browserUrl || "http://127.0.0.1:" + port,
		address = base + "/#" + encodeURIComponent(title);
	output.info("Preview " + title + " at " + address);
	if(!previewPanel) {
		previewPanel = vscode.window.createWebviewPanel("tiddlywiki.lsp.preview", "Preview", { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, { enableScripts: true, retainContextWhenHidden: true });
		previewPanel.onDidDispose(function() {
			previewPanel = null;
			previewBase = null;
		});
	}
	previewPanel.title = "Preview " + title;
	// Another tiddler of the same wiki only moves the fragment, so the wiki does not boot again.
	if(previewBase === base) {
		previewPanel.webview.postMessage({ address: address });
		previewPanel.reveal(previewPanel.viewColumn, true);
	} else {
		previewBase = base;
		previewPanel.webview.html = previewHtml(address, base);
	}
}

/**
 * The running wiki in a frame that fills the panel; the page script moves the frame when asked.
 * @param {string} address - wiki URL
 * @param {string} base - the wiki's origin, eg: http://127.0.0.1:8080
 * @returns {string} HTML
 */
function previewHtml(address, base) {
	const nonce = crypto.randomBytes(16).toString("base64");
	return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src ${base}; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">
	html, body, iframe { margin: 0; padding: 0; border: 0; width: 100%; height: 100%; overflow: hidden; }
</style>
</head>
<body>
<iframe id="wiki" src="${address}"></iframe>
<script nonce="${nonce}">
	const frame = document.getElementById("wiki");
	window.addEventListener("message", (event) => {
		if(event.data && event.data.address) {
			frame.src = event.data.address;
		}
	});
</script>
</body>
</html>`;
}

/**
 * Follows a wiki (re)started with --lsp when it is this window's wiki, or when the window has none.
 * @param {object} uri - .tw-mcp/lsp file
 * @returns {void}
 */
function discoveryChanged(uri) {
	const config = vscode.workspace.getConfiguration("tiddlywiki.lsp");
	if(configuredPort(config) !== undefined || (target && target.wiki)) {
		return;
	}
	const connected = !!(client && client.isRunning());
	if(connected && target && target.file !== uri.fsPath) {
		return;
	}
	const data = readDiscovery(uri.fsPath);
	if(!data || (connected && target.port === data.port)) {
		return;
	}
	clearTimeout(reconnectTimer);
	reconnectTimer = setTimeout(function() {
		restart();
	}, RECONNECT_DELAY_MS);
}

// A shadow, a module or a tiddler packed into a .json file has no file to open,
// so the editor shows the wiki's own text of it, read-only, under this scheme.
const views = {
	provideTextDocumentContent: function(uri) {
		// A view names no wiki, so in the fleet it is served by the wiki of the active editor.
		const active = clientFor();
		if(!active) {
			return "TiddlyWiki LSP is not connected, so this tiddler cannot be shown.";
		}
		return active.client.sendRequest("tiddlywiki/tiddler", { uri: uri.toString() }).then(function(result) {
			return result.text;
		});
	}
};

/**
 * Activates the extension.
 * @param {object} context - extension context
 * @returns {void}
 */
function activate(context) {
	// A log channel: the language client writes to it with error() and info().
	output = vscode.window.createOutputChannel("TiddlyWiki LSP", { log: true });
	statusItem = vscode.window.createStatusBarItem("tiddlywiki.lsp.status", vscode.StatusBarAlignment.Right, 100);
	statusItem.name = "TiddlyWiki LSP";
	statusItem.command = "tiddlywiki.lsp.showOutput";
	const watcher = vscode.workspace.createFileSystemWatcher(DISCOVERY_GLOB, false, false, true),
		connectWatcher = vscode.workspace.createFileSystemWatcher(fleetLib.CONNECT_GLOB);
	fleet = fleetLib.createFleet({
		output: output,
		// Read at each sync: tw5.com-server gets tw-mcp only from the command's +plugins.
		get command() {
			return vscode.workspace.getConfiguration("tiddlywiki.lsp").get("command") || DEFAULT_COMMAND;
		},
		buildClient: function(wiki, selector) {
			return buildClient({ wiki: wiki }, selector);
		},
		onChange: function() {
			if(fleetMode) {
				showFleetStatus();
			}
		}
	});
	context.subscriptions.push(
		connectWatcher,
		connectWatcher.onDidCreate(fleetChanged),
		connectWatcher.onDidChange(fleetChanged),
		connectWatcher.onDidDelete(fleetChanged),
		output,
		statusItem,
		vscode.commands.registerCommand("tiddlywiki.lsp.showOutput", function() {
			output.show(true);
		}),
		vscode.commands.registerCommand("tiddlywiki.lsp.preview", previewInWiki),
		vscode.commands.registerCommand("tiddlywiki.lsp.listUndefinedCalls", listUndefinedCalls),
		vscode.workspace.registerTextDocumentContentProvider("tiddlywiki", views),
		vscode.commands.registerCommand("tiddlywiki.lsp.reconnect", function() {
			return restart();
		}),
		watcher,
		watcher.onDidCreate(discoveryChanged),
		watcher.onDidChange(discoveryChanged),
		vscode.workspace.onDidGrantWorkspaceTrust(function() {
			return restart();
		}),
		vscode.workspace.onDidChangeConfiguration(function(event) {
			if(event.affectsConfiguration("tiddlywiki.lsp")) {
				return restart();
			}
		}),
		{ dispose: function() { deactivated = true; clearTimeout(reconnectTimer); clearTimeout(fleetTimer); stop(); } }
	);
	linkUnderline.activate(context);
	restart();
}

/**
 * Deactivates the extension.
 * @returns {Promise<void>}
 */
function deactivate() {
	deactivated = true;
	return stop();
}

module.exports = { activate: activate, deactivate: deactivate };
