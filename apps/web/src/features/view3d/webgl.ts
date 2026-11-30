let support: boolean | null = null;

/**
 * Whether this browser can create a WebGL context at all (some turn it off, or block it on old GPUs). Probed once
 * per page load and the probe's context released straight away: browsers keep only a few contexts alive (~16 in
 * Chrome) and drop the oldest, so probing on every 3D open would eventually cost the real view its context.
 */
export function hasWebGL(): boolean {
  if (support !== null) return support;
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
    support = Boolean(gl);
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
  } catch {
    support = false;
  }
  return support;
}
