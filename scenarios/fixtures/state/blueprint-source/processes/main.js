export default {
  id: "pack.main",
  version: "1.0.0",
  input: { type: "object" },
  output: { type: "object" },
  async run(context, input) {
    return { done: await context.task("work", input) };
  },
};
