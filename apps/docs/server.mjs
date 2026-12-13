import { fetch } from "./ui/host.mjs";

const server = Bun.serve({ port: Number(process.env.PORT ?? 3001), fetch });
console.log(`Listening on ${server.url}`);
