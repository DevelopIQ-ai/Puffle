import { sleep } from "eve/tools/sleep";

/**
 * A durable, cancellable wait. Unlike `bash sleep`, this parks the workflow
 * without keeping a sandbox command open, so Eve can settle a cancelled turn
 * as soon as it receives the cancel request.
 */
export default sleep;
