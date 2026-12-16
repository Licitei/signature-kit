import { workerData } from "node:worker_threads";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeWorkerRunner from "@effect/platform-node/NodeWorkerRunner";
import { Layer } from "effect";
import * as RpcServer from "effect/rpc/RpcServer";
import { nodeRpcServerLayer } from "./node-rpc-server.ts";

NodeRuntime.runMain(
  Layer.launch(
    nodeRpcServerLayer(workerData ?? {}).pipe(
      Layer.provide(RpcServer.layerProtocolWorkerRunner),
      Layer.provide(NodeWorkerRunner.layer),
    ),
  ),
);
