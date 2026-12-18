"use strict";

/*
One language client per running wiki, for a window whose wikis are started and
stopped at will. A running tw-mcp primary is found by its .tw-mcp/connect file;
each client answers only for the files of its own wiki.
*/

const fs = require("fs");
const path = require("path");
const vscode = require("vscode");

const CONNECT_GLOB = "**/.tw-mcp/connect";
const WIKI_INFO_GLOB = "**/tiddlywiki.info";
const EXCLUDE_GLOB = "**/node_modules/**";
const TW_MCP_PLUGIN = "wikilabs/tw-mcp";
const LANGUAGES = ["tid", "tiddlywiki5"];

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
 * A path in a form two spellings of the same folder share, since Windows paths ignore case.
 * @param {string} p - absolute path
 * @returns {string} Normalised path
 */
function samePath(p) {
	const resolved = path.resolve(p);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Reads a JSON file, returning null for a file another process is rewriting.
 * @param {string} file - path
 * @returns {(object|null)} Data
 */
function readJson(file) {
	if(!fs.existsSync(file)) {
		return null;
	}
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch(err) {
		if(err instanceof SyntaxError) {
			return null;
		}
		throw err;
	}
}

/**
 * The folder a running primary was started on: one whose tiddlywiki.info includes its folder first, else the folder itself.
 * @param {string} canonical - folder holding .tw-mcp/connect
 * @param {Array<{dir: string, info: object}>} infos - every tiddlywiki.info in the workspace
 * @returns {({dir: string, info: object}|null)} The server wiki
 */
function serverWikiOf(canonical, infos) {
	const target = samePath(canonical),
		serverDir = samePath(canonical + "-server"),
		usesMcp = function(entry) { return (entry.info.plugins || []).includes(TW_MCP_PLUGIN); };
	const including = infos.filter(function(entry) {
		const first = (entry.info.includeWikis || [])[0];
		return first !== undefined && samePath(path.resolve(entry.dir, typeof first === "string" ? first : first.path)) === target;
	});
	// tw5.com-server gets tw-mcp from the command line, and zh-Hant also includes tw5.com first.
	return including.find(usesMcp) || including.find(function(entry) { return samePath(entry.dir) === serverDir; }) || including[0] ||
		infos.find(function(entry) { return samePath(entry.dir) === target && usesMcp(entry); }) || null;
}

/**
 * The folders of the plugins a wiki loads, found through TIDDLYWIKI_PLUGIN_PATH as TiddlyWiki finds them.
 * @param {object} info - parsed tiddlywiki.info
 * @returns {string[]} Plugin folders
 */
function pluginFolders(info) {
	const roots = (process.env.TIDDLYWIKI_PLUGIN_PATH || "").split(path.delimiter).filter(function(root) {
		return root && path.isAbsolute(root);
	});
	const found = [];
	(info.plugins || []).forEach(function(name) {
		const dir = roots.map(function(root) { return path.join(root, name); }).find(function(candidate) {
			return fs.existsSync(path.join(candidate, "plugin.info"));
		});
		if(dir) {
			found.push(dir);
		}
	});
	return found;
}

/**
 * Gives each wiki its folders: its own, its includes, and the plugin named after it, so other wikis never change them.
 * @param {object[]} wikis - wikis with path, includes and plugins
 * @returns {void}
 */
function assignFolders(wikis) {
	wikis.forEach(function(wiki) {
		const name = path.basename(wiki.path).replace(/-server$/, "");
		wiki.folders = [wiki.path].concat(wiki.includes, wiki.plugins.filter(function(dir) {
			return path.basename(dir) === name;
		}));
	});
}

/**
 * Every wiki with a live tw-mcp primary in the workspace.
 * @param {string} command - command that starts TiddlyWiki
 * @returns {Promise<object[]>} Wikis as { key, path, includes, plugins, folders, label }
 */
async function discoverWikis(command) {
	const connects = await vscode.workspace.findFiles(CONNECT_GLOB, EXCLUDE_GLOB, 200),
		infoUris = await vscode.workspace.findFiles(WIKI_INFO_GLOB, EXCLUDE_GLOB, 1000),
		infos = infoUris.map(function(uri) {
			return { dir: path.dirname(uri.fsPath), info: readJson(uri.fsPath) };
		}).filter(function(entry) { return entry.info; }),
		wikis = [],
		seen = new Set();
	connects.forEach(function(uri) {
		const data = readJson(uri.fsPath);
		if(!data || !data.pid || !data.pipe || !isAlive(data.pid)) {
			return;
		}
		const canonical = path.dirname(path.dirname(uri.fsPath)),
			server = serverWikiOf(canonical, infos);
		if(!server || seen.has(samePath(server.dir))) {
			return;
		}
		seen.add(samePath(server.dir));
		wikis.push({
			key: samePath(server.dir),
			path: server.dir,
			command: command,
			label: "lsp-" + path.basename(server.dir).replace(/-server$/, ""),
			includes: (server.info.includeWikis || []).map(function(entry) {
				return path.resolve(server.dir, typeof entry === "string" ? entry : entry.path);
			}),
			plugins: pluginFolders(server.info)
		});
	});
	assignFolders(wikis);
	return wikis;
}

/**
 * The documents a wiki's client answers for: tiddler files below its folders.
 * @param {object} wiki - wiki with folders
 * @returns {object[]} VS Code document selector
 */
function selectorOf(wiki) {
	const selector = [];
	wiki.folders.forEach(function(folder) {
		// The client converts its selector from the LSP form, whose base is a URI string; a vscode.RelativePattern is dropped.
		const pattern = { baseUri: vscode.Uri.file(folder).toString(), pattern: "**" };
		LANGUAGES.forEach(function(language) {
			selector.push({ scheme: "file", language: language, pattern: pattern });
		});
	});
	return selector;
}

/**
 * Manages one client per running wiki.
 * @param {object} options - output, buildClient(wiki, selector), onChange()
 * @returns {object} Fleet with sync, stop, clientFor, entries
 */
function createFleet(options) {
	const entries = new Map(); // wiki key -> { wiki, client, mcpServer, signature }
	let chain = Promise.resolve();

	function signature(wiki) {
		return JSON.stringify(wiki.folders.map(samePath).sort());
	}

	async function startEntry(wiki) {
		const entry = { wiki: wiki, client: null, mcpServer: null, signature: signature(wiki), state: "starting" };
		entries.set(wiki.key, entry);
		const client = options.buildClient(wiki, selectorOf(wiki));
		entry.client = client;
		client.onNotification("tiddlywiki/mcpServer", function(params) {
			entry.mcpServer = params.server;
			options.onChange();
		});
		client.onDidChangeState(function() {
			entry.state = client.isRunning() ? "running" : "starting";
			options.onChange();
		});
		options.output.info("Fleet: starting " + wiki.path + " for " + wiki.folders.join(", "));
		options.onChange();
		try {
			await client.start();
		} catch(err) {
			entry.state = "stopped";
			options.output.error("Fleet: " + wiki.path + " did not start: " + err.message);
			options.onChange();
		}
	}

	async function stopEntry(key) {
		const entry = entries.get(key);
		entries.delete(key);
		options.output.info("Fleet: stopping " + entry.wiki.path);
		options.onChange();
		if(entry.client) {
			// A client that never started has nothing to stop, and says so by throwing.
			await entry.client.stop().then(undefined, function(err) {
				options.output.warn("Fleet: stopping " + entry.wiki.path + ": " + err.message);
			});
		}
	}

	async function doSync() {
		const wikis = await discoverWikis(options.command),
			wanted = new Map(wikis.map(function(wiki) { return [wiki.key, wiki]; }));
		for(const key of Array.from(entries.keys())) {
			const wiki = wanted.get(key);
			if(!wiki || signature(wiki) !== entries.get(key).signature) {
				await stopEntry(key);
			}
		}
		for(const wiki of wikis) {
			if(!entries.has(wiki.key)) {
				await startEntry(wiki);
			}
		}
	}

	function queue(task) {
		chain = chain.then(task).then(undefined, function(err) {
			options.output.error("Fleet: " + err.message);
		});
		return chain;
	}

	return {
		sync: function() {
			return queue(doSync);
		},
		stop: function() {
			return queue(async function() {
				for(const key of Array.from(entries.keys())) {
					await stopEntry(key);
				}
			});
		},
		// The entry whose folders hold a file, else null.
		entryFor: function(uri) {
			if(!uri || uri.scheme !== "file") {
				return null;
			}
			const file = samePath(uri.fsPath);
			for(const entry of entries.values()) {
				if(entry.wiki.folders.some(function(folder) { return file.startsWith(samePath(folder) + path.sep); })) {
					return entry;
				}
			}
			return null;
		},
		entries: function() {
			return Array.from(entries.values());
		}
	};
}

exports.createFleet = createFleet;
exports.CONNECT_GLOB = CONNECT_GLOB;
// Test seams: folder choice without VS Code.
exports.serverWikiOf = serverWikiOf;
exports.assignFolders = assignFolders;
exports.selectorOf = selectorOf;
