/** Loads an optional peer dependency, or says how to install it where this package finds it. */
export async function loadOptionalPackage<TModule>(
  name: string,
  purpose: string,
  load: () => Promise<TModule>,
): Promise<TModule> {
  try {
    return await load();
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ERR_MODULE_NOT_FOUND") {
      throw error;
    }
    // npx keeps the CLI in a folder of its own, and packages of the project are out of reach there.
    throw new Error(
      `${name} is required for ${purpose}. Install it together with the CLI (npm install --save-dev @talvy/cli ${name}), or run npx -p @talvy/cli -p ${name} talvy ...`,
      { cause: error },
    );
  }
}
