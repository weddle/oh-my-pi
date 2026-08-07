/**
 * Update plugins or explain how to update the Guardian fork.
 */

import { Command, Flags } from "@oh-my-pi/pi-utils/cli";
import * as pluginCli from "../cli/plugin-cli";
import * as updateCli from "../cli/update-cli";
import { initTheme } from "../modes/theme/theme";

export default class Update extends Command {
	static description = "Update plugins; core self-update is disabled in the Guardian fork";
	static flags = {
		force: Flags.boolean({
			char: "f",
			description: "Core update option (disabled in Guardian fork)",
			default: false,
		}),
		check: Flags.boolean({
			char: "c",
			description: "Core update option (disabled in Guardian fork)",
			default: false,
		}),
		plugins: Flags.boolean({ char: "l", description: "Update installed plugins", default: false }),
	};

	static examples = [
		"omp update -l",
		"# Core updates are source-managed and this command refuses to replace the fork\n  omp update",
	];

	async run(): Promise<void> {
		const { flags } = await this.parse(Update);
		await initTheme();
		if (flags.plugins) {
			await pluginCli.runPluginCommand({ action: "upgrade", args: [], flags: {} });
		} else {
			await updateCli.runUpdateCommand({ force: flags.force, check: flags.check });
		}
	}
}
