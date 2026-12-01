export interface SecretProvider {
	get(name: string, caller: string): string;
}

export class MissingSecret extends Error {
	constructor(readonly secretName: string) {
		super(`missing secret: ${secretName}`);
		this.name = "MissingSecret";
	}
}

/** Reads secrets from environment variables. Same signature as the future vault. */
export class EnvSecretProvider implements SecretProvider {
	constructor(
		private readonly mapping: Record<string, string> = {
			fred: "FRED_API_KEY",
			sec_user_agent: "SEC_USER_AGENT",
		},
	) {}

	get(name: string, _caller: string): string {
		const envVar = this.mapping[name];
		const v = envVar ? process.env[envVar] : undefined;
		if (!v) throw new MissingSecret(name);
		return v;
	}
}
