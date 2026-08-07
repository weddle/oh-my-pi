/**
 * Root command for the coding agent CLI.
 */

import { Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { type Args as ParsedArgs, parseArgs, reportCliUsageError } from "../cli/args";
import { runRootCommand } from "../main";
import { prepareAcpTerminalAuthArgs } from "../modes/acp/terminal-auth";
import { launchHelp } from "./launch-help";

export default class Index extends Command {
	static description = launchHelp.description;
	static hidden = launchHelp.hidden;
	static args = launchHelp.args;
	static flags = {
		...launchHelp.flags,
		"approval-mode": Flags.string({
			options: ["always-ask", "write", "yolo", "ask", "approve-for-me"],
			description:
				"Root approval mode for this session (always-ask|write|yolo; legacy ask/approve-for-me map onto the Guardian axis)",
		}),
		guardian: Flags.string({
			options: ["always", "headless", "off"],
			description: "Guardian reviewer for this session (always|headless|off)",
		}),
	};
	static examples = launchHelp.examples;

	static strict = false;

	async run(): Promise<void> {
		const { args } = prepareAcpTerminalAuthArgs(this.argv);
		let parsed: ParsedArgs;
		try {
			parsed = parseArgs(args);
		} catch (error) {
			if (reportCliUsageError(error)) {
				process.exitCode = 2;
				return;
			}
			throw error;
		}
		await runRootCommand(parsed, args);
	}
}
