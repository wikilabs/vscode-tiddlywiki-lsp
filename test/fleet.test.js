"use strict";

/*
Pins how the fleet decides which wiki a running tw-mcp primary belongs to and
which folders each wiki's language client answers for.

Run: node --test test/fleet.test.js

To replicate by hand in an extension host, start two wikis with `npm start`
(eg: editions/bundler-server and editions/uni-link-server), open a .tid file of
each, and hover: each file is answered by its own wiki's server.
*/

const { test } = require("node:test");
const assert = require("node:assert");
const Module = require("node:module");
const path = require("node:path");

// fleet.js requires vscode at load time; only Uri.file is used, by selectorOf.
const vscodeStub = { Uri: { file: (p) => ({ toString: () => "file:///" + p.replace(/\\/g, "/") }) } };
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
	return request === "vscode" ? vscodeStub : originalLoad.call(this, request, parent, isMain);
};
const fleet = require("../fleet");
Module._load = originalLoad;
const { RelativePattern } = require("vscode-languageserver-protocol");

const ROOT = path.resolve("/wikis");

function info(dir, plugins, includeWikis) {
	return { dir: path.join(ROOT, dir), info: { plugins: plugins, includeWikis: includeWikis } };
}

test("a primary in an included edition belongs to the -server edition that includes it", () => {
	const infos = [
		info("bundler", ["wikilabs/bundler"]),
		info("bundler-server", ["wikilabs/bundler", "wikilabs/tw-mcp"], ["../bundler"])
	];
	assert.strictEqual(fleet.serverWikiOf(path.join(ROOT, "bundler"), infos).dir, path.join(ROOT, "bundler-server"));
});

test("an includer that loads tw-mcp wins over one that does not", () => {
	const infos = [
		info("plain", ["wikilabs/bundler"], ["../bundler"]),
		info("bundler-server", ["wikilabs/tw-mcp"], ["../bundler"])
	];
	assert.strictEqual(fleet.serverWikiOf(path.join(ROOT, "bundler"), infos).dir, path.join(ROOT, "bundler-server"));
});

// TiddlyWiki5's tw5.com-server loads tw-mcp from the command line, and zh-Hant also includes tw5.com first.
test("without a tw-mcp includer, the -server includer wins over other includers", () => {
	const infos = [
		info("zh-Hant", ["tiddlywiki/internals"], [{ path: "../tw5.com", "read-only": true }]),
		info("tw5.com-server", ["tiddlywiki/tiddlyweb"], ["../tw5.com"])
	];
	assert.strictEqual(fleet.serverWikiOf(path.join(ROOT, "tw5.com"), infos).dir, path.join(ROOT, "tw5.com-server"));
});

test("a wiki that includes nothing and loads tw-mcp is its own server", () => {
	const infos = [info("solo", ["wikilabs/tw-mcp"])];
	assert.strictEqual(fleet.serverWikiOf(path.join(ROOT, "solo"), infos).dir, path.join(ROOT, "solo"));
});

test("a folder no tiddlywiki.info serves has no server wiki", () => {
	assert.strictEqual(fleet.serverWikiOf(path.join(ROOT, "nowhere"), [info("other", ["wikilabs/tw-mcp"])]), null);
});

function wiki(name, plugins) {
	return { path: path.join(ROOT, name + "-server"), includes: [path.join(ROOT, name)], plugins: plugins.map((p) => path.join("/plugins", p)) };
}

test("a wiki gets only the plugin named after it", () => {
	const bundler = wiki("bundler", ["wikilabs/bundler", "wikilabs/tw-mcp", "wikilabs/link-to-tabs"]),
		unilink = wiki("uni-link", ["wikilabs/uni-link", "wikilabs/tw-mcp", "wikilabs/bundler"]);
	fleet.assignFolders([bundler, unilink]);
	assert.deepStrictEqual(bundler.folders, [bundler.path, path.join(ROOT, "bundler"), path.join("/plugins", "wikilabs/bundler")]);
	assert.deepStrictEqual(unilink.folders, [unilink.path, path.join(ROOT, "uni-link"), path.join("/plugins", "wikilabs/uni-link")]);
});

// The client drops a pattern it does not recognise, and the client then answers every .tid file.
test("each folder becomes a pattern the language client accepts", () => {
	const selector = fleet.selectorOf({ folders: [path.join(ROOT, "bundler-server"), path.join(ROOT, "bundler")] });
	assert.strictEqual(selector.length, 4);
	for(const filter of selector) {
		assert.ok(RelativePattern.is(filter.pattern), JSON.stringify(filter.pattern));
		assert.strictEqual(filter.scheme, "file");
	}
});

// A second wiki starting must not restart the first one's client.
test("a wiki's folders do not depend on which other wikis run", () => {
	const alone = wiki("bundler", ["wikilabs/bundler", "tiddlywiki/tiddlyweb", "wikilabs/link-to-tabs"]);
	fleet.assignFolders([alone]);
	const together = wiki("bundler", ["wikilabs/bundler", "tiddlywiki/tiddlyweb", "wikilabs/link-to-tabs"]);
	fleet.assignFolders([together, wiki("uni-link", ["wikilabs/uni-link", "tiddlywiki/tiddlyweb"])]);
	assert.deepStrictEqual(alone.folders, together.folders);
});
