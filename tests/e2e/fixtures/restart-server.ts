globalThis.fetch = async () => {
  throw new Error("Release restart fixture blocked an unexpected outbound network request.");
};

await import("../../../server/index.ts");
