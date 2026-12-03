export type PushKind =
	| "brief"
	| "event"
	| "rule"
	| "reconcile"
	| "system"
	| "confirm";

/** Plain text in, rendered per channel. JSON-safe: it is stored in the outbox. */
export interface PushMessage {
	kind: PushKind;
	title: string;
	body: string;
	buttons?: { text: string; data: string }[];
	/** "resent": a crash left delivery unknown, so this is a possible duplicate. */
	marker?: "resent";
}

/** Every push channel implements this; Telegram is the only one in step 1. */
export interface PushChannel {
	id: string;
	send(m: PushMessage): Promise<{ remoteId: string }>;
	test(): Promise<{ ok: boolean; detail: string }>;
}

/** Transient failure (rate limit, network, server error): retry after `seconds`. */
export class PushRetryLater extends Error {
	constructor(
		readonly seconds: number,
		detail: string,
	) {
		super(`推送暂时失败，${seconds} 秒后重试：${detail}`);
		this.name = "PushRetryLater";
	}
}

/** Retrying will not help (bad chat id, bot blocked, invalid message). */
export class PushPermanent extends Error {
	constructor(detail: string) {
		super(`推送失败：${detail}`);
		this.name = "PushPermanent";
	}
}
