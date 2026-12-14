export type BrowserStartupStage = "access" | "lookup" | "profile" | "provider" | "home" | "home_image" | "cookies" | "image" | "login_view" | "server_other" | "server_total";
export type BrowserStartupStages = Partial<Record<BrowserStartupStage, number>>;
export interface BrowserAccessTiming {
  authMs?: number;
  permissionMs?: number;
  ownerMs?: number;
  admissionMs?: number;
  billingMs?: number;
}
export interface BrowserImageTiming {
  socketOpenMs?: number;
  targetsFoundMs?: number;
  attachedMs?: number;
  streamStartedMs?: number;
  frameMs?: number;
  outcome?: "frame" | "timeout" | "unavailable";
}
export interface BrowserStartupTiming {
  stages: BrowserStartupStages;
  access?: BrowserAccessTiming;
  scope?: Partial<Record<"session" | "mapping" | "tenant", number>>;
  image?: BrowserImageTiming;
  requestMs?: number;
  receivedAt?: number;
}

/** An opt-in measurement records only elapsed time, never provider credentials. */
export async function timeBrowserStartup<T>(stages: BrowserStartupStages | undefined, stage: BrowserStartupStage, work: () => Promise<T>): Promise<T> {
  if (stages === undefined) return work();
  const started = performance.now();
  try {
    return await work();
  } finally {
    stages[stage] = (stages[stage] ?? 0) + performance.now() - started;
  }
}
