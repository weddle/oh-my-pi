import { Command } from "@oh-my-pi/pi-utils/cli";
import apacheLicense from "../../LICENSE-APACHE" with { type: "text" };
import mitLicense from "../../LICENSE-MIT" with { type: "text" };
import notice from "../../NOTICE" with { type: "text" };

const PREAMBLE = "Oh My Pi Guardian fork\nSPDX-License-Identifier: MIT AND Apache-2.0\n\nNOTICE\n\n";
export function renderLicenses(): string {
	return PREAMBLE + notice + "\nMIT License\n\n" + mitLicense + "\nApache License 2.0\n\n" + apacheLicense;
}

export default class Licenses extends Command {
	static description = "Print license terms and third-party attribution notices";
	static aliases = ["license"];

	async run(): Promise<void> {
		await Bun.write(Bun.stdout, renderLicenses());
	}
}
