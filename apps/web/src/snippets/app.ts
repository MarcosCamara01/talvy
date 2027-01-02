import type { TalvyContext, TalvyRuntime } from "@talvy/core";

export declare const runtime: TalvyRuntime;
export declare function getSession(req: Request): Promise<TalvyContext | null>;
export declare function verifyAgentToken(token: string): Promise<TalvyContext | null>;
