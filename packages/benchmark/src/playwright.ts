/** Loads the optional Playwright peer dependency, or explains which feature needs it. */
export async function loadPlaywright(purpose: string): Promise<typeof import("playwright")> {
  try {
    return await import("playwright");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Playwright is required for ${purpose}. Install 'playwright' to use it. (${detail})`,
    );
  }
}
