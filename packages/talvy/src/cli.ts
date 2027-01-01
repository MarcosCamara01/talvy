import { runCli } from "@talvy/cli";

process.exitCode = await runCli(process.argv.slice(2));
