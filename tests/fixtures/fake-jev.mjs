import { appendFileSync } from "node:fs";
// Only preloaded by the offline demo, in a separate process.
globalThis.fetch = async (url, options) => {
  const request = JSON.parse(options.body);
  appendFileSync(process.env.TRACE, `${JSON.stringify({ url, request })}\n`);
  if (options.headers.Authorization !== "Bearer offline-secret" || options.redirect !== "manual")
    throw new Error("Credentials");
  const scores = JSON.parse(process.env.SCORES);
  const answers = {};
  for (const [qid, { instructions }] of Object.entries(request.questions)) {
    answers[qid] = { type: "noul", noul: scores[instructions.test_name] ?? 0.1 };
  }
  if (process.env.BROKEN === "partial") delete answers[Object.keys(answers)[0]];
  if (process.env.BROKEN === "auth")
    return new Response("PRIVATE_PROVIDER_DETAIL", { status: 401 });
  return Response.json({
    model: request.model,
    answers,
    usage: { input_tokens: 17, output_tokens: 4 },
  });
};
