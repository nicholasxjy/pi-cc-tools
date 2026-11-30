import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);

// Pi hands extensions its global theme Proxy as ctx.ui.theme: the same object before and
// after /theme or a light/dark switch. The spinner verb color must follow the new theme.
const agentDir = mkdtempSync(join(tmpdir(), "spinner-theme-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;

const { Loader } = await import("@earendil-works/pi-tui");
const themeModule = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
themeModule.initTheme("dark", false);
const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
const fakePi = {
	on: (event: string, handler: any) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
	registerCommand() {},
	registerShortcut() {},
	getThinkingLevel: () => "off",
};
(await import("../extensions/spinner.ts")).default(fakePi as any);

const messages: string[] = [];
const ctx = {
	hasUI: true,
	ui: {
		theme: themeModule.theme,
		setWorkingMessage: (message?: string) => { if (message) messages.push(message); },
		setWorkingIndicator() {},
		setStatus() {},
		notify() {},
	},
};
async function fire(event: string, payload: unknown = {}) {
	for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
}
const verbColor = () => {
	const last = messages.at(-1) ?? "";
	return /^(\x1b\[[0-9;]*m)/.exec(last)?.[1];
};

test.after(async () => {
	await fire("agent_end", { messages: [] });
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
});

function spinnerFrame(): string {
	const loader = new Loader({ requestRender() {} } as any,
		(frame) => themeModule.theme.fg("accent", frame), (message) => message, "Loading");
	loader.stop();
	return loader.render(80).join("\n");
}

test("the spinner verb follows a theme switch on the same theme proxy", async () => {
	await fire("agent_start");
	await fire("turn_start");
	const dark = verbColor();
	assert.ok(dark, "a colored working message was set");
	assert.equal(dark, themeModule.theme.getFgAnsi("borderAccent"));

	themeModule.setTheme("light", false);
	const light = themeModule.theme.getFgAnsi("borderAccent");
	assert.notEqual(light, dark, "the two built-in themes use different accents");
	await fire("turn_start");
	assert.equal(verbColor(), light);
	assert.ok(spinnerFrame().includes(`${themeModule.theme.getFgAnsi("accent")}·`));
});

test("the spinner glyph and verb use dark/light Claude orange with adaptive colors off", async () => {
	const fixedOrange: Record<string, string> = {
		dark: "\x1b[38;2;215;119;87m",
		light: "\x1b[38;2;190;84;46m",
	};
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ themeAdaptive: false }));
	const bustKey = Symbol.for("pi-claude-style-tools:spinner-settings-bust");
	(globalThis as any)[bustKey] = ((globalThis as any)[bustKey] ?? 0) + 1;
	for (const name of ["dark", "light"]) {
		const expected = fixedOrange[name];
		themeModule.setTheme(name, false);
		await fire("turn_start");
		assert.equal(verbColor(), expected);
		const frame = spinnerFrame();
		assert.ok(frame.includes(`${expected}·`), JSON.stringify(frame));
	}

	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ themeAdaptive: true }));
	(globalThis as any)[bustKey]++;
	await fire("turn_start");
	assert.equal(verbColor(), themeModule.theme.getFgAnsi("borderAccent"));
	assert.ok(spinnerFrame().includes(`${themeModule.theme.getFgAnsi("accent")}·`));
});

test("spinner glyph and verb both follow the active session ctx.cwd settings consistently", async () => {
	const orange = "\x1b[38;2;215;119;87m";
	const launchCwd = mkdtempSync(join(tmpdir(), "spinner-launch-cwd-"));
	const sessionCwd = mkdtempSync(join(tmpdir(), "spinner-session-cwd-"));
	const prevCwd = process.cwd();
	mkdirSync(join(launchCwd, ".pi"), { recursive: true });
	mkdirSync(join(sessionCwd, ".pi"), { recursive: true });
	const bustKey = Symbol.for("pi-claude-style-tools:spinner-settings-bust");
	try {
		// Launch dir says adaptive=false; resumed session project says adaptive=true.
		writeFileSync(join(launchCwd, ".pi", "settings.json"), JSON.stringify({ themeAdaptive: false }));
		writeFileSync(join(sessionCwd, ".pi", "settings.json"), JSON.stringify({ themeAdaptive: true }));
		process.chdir(launchCwd);
		themeModule.setTheme("dark", false);
		(globalThis as any)[bustKey] = ((globalThis as any)[bustKey] ?? 0) + 1;

		const sessionCtx = { ...ctx, cwd: sessionCwd };
		for (const handler of handlers.get("session_start") ?? []) await handler({ reason: "resume" }, sessionCtx);
		for (const handler of handlers.get("turn_start") ?? []) await handler({}, sessionCtx);
		assert.equal(verbColor(), themeModule.theme.getFgAnsi("borderAccent"));
		assert.ok(spinnerFrame().includes(`${themeModule.theme.getFgAnsi("accent")}·`), "glyph follows ctx.cwd adaptive=true");

		// Flip: launch dir adaptive=true, session project adaptive=false.
		writeFileSync(join(launchCwd, ".pi", "settings.json"), JSON.stringify({ themeAdaptive: true }));
		writeFileSync(join(sessionCwd, ".pi", "settings.json"), JSON.stringify({ themeAdaptive: false }));
		(globalThis as any)[bustKey]++;
		for (const handler of handlers.get("turn_start") ?? []) await handler({}, sessionCtx);
		assert.equal(verbColor(), orange);
		assert.ok(spinnerFrame().includes(`${orange}·`), "glyph follows ctx.cwd adaptive=false");
	} finally {
		process.chdir(prevCwd);
		rmSync(launchCwd, { recursive: true, force: true });
		rmSync(sessionCwd, { recursive: true, force: true });
	}
});
