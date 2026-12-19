export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") {
    return;
  }
  const { registerWorkerStartup } = await import("@/lib/agent/startup");
  registerWorkerStartup();
}
