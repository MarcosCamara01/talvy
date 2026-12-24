// @talvy/cli doesn't export its command, so this loads the file next to its entry point.
const { runCli } = await import(new URL("./cli.js", import.meta.resolve("@talvy/cli")).href);

process.exitCode = await runCli(process.argv.slice(2));

export {};
