/**
 * Request body limits. Structured JSON routes get 1 MiB: their largest legitimate bodies are a run, agent-run or
 * gateway input of 200 000 characters (0.57 MiB even in 3-byte UTF-8). Routes that carry base64 documents, whole
 * evidence or qualification-pack bundles, frozen test sets (2 MiB ASCII at the schema maxima) or privacy term lists
 * (1.6 MiB in 3-byte UTF-8) opt into the upload limit, which keeps the earlier 15 MiB. Fastify answers 413.
 */
export const defaultBodyLimit = 1024 * 1024;
export const uploadBodyLimit = 15 * 1024 * 1024;

/** Route options for a route that needs the upload limit. */
export const uploadBody = { bodyLimit: uploadBodyLimit };
