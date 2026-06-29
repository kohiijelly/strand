// Common types used by every node-builder module under ./ops.
//
// A `NodeSegment` is the unit a builder returns: a sub-chain of AudioNodes
// with a defined input and output, plus a list of every node it owns so the
// graph builder can call .disconnect() on each one when the chain is retired.

export type NodeSegment = {
  input: AudioNode;
  output: AudioNode;
  /** Every node the segment created. Used for tear-down; safe to disconnect
   *  even if already disconnected. */
  nodes: AudioNode[];
};

/** Context every op builder needs. Threading this through lets us avoid a
 *  cluster of module-level singletons. */
export type BuildContext = {
  ctx: AudioContext;
  bpm: number;
};
