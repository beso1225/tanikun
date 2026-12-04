/*
 * Vitest entry point for the Phase 6 crypto spike.
 *
 * The spike test uses only the Workers runtime and the local D1 binding. It
 * never sends a request through the product Worker bridge, so this entry has
 * no route and deliberately avoids importing the MoonBit build output.
 */

export default {
  fetch() {
    return new Response(null, { status: 404 });
  },
};
