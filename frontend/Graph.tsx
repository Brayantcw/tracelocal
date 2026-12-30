import { useMemo, useState } from "react";
import { Background, Controls, ReactFlow, type Edge, type Node } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { Span } from "./src";

type Part = Span & { calls: Span[]; failures: number };
type Branch = { span: Part; children: Branch[]; depth: number; x: number };

function layout(ordered: [Part, number][], folded: Set<string>) {
  // The input is a preorder walk. Bridge hidden internal spans to the closest visible ancestor.
  const stack: [Branch, number][] = [];
  const branches: Branch[] = [];
  let leaf = 0;
  for (const [span, depth] of ordered) {
    while (stack.length && stack.at(-1)![1] >= depth) stack.pop();
    const parent = stack.at(-1)?.[0];
    const branch = { span, children: [], depth: stack.length, x: 0 };
    parent?.children.push(branch);
    stack.push([branch, depth]);
    branches.push(branch);
  }
  const visible: Branch[] = [];
  let skip = Infinity;
  for (const branch of branches) {
    if (branch.depth > skip) continue;
    skip = folded.has(branch.span.id) ? branch.depth : Infinity;
    if (!branch.children.length || skip !== Infinity) branch.x = leaf++ * 207;
    visible.push(branch);
  }
  for (let i = visible.length - 1; i >= 0; i--) {
    const { children, span } = visible[i];
    if (children.length && !folded.has(span.id)) {
      visible[i].x = (children[0].x + children.at(-1)!.x) / 2;
    }
  }
  return visible;
}

function sharedName(names: string[]) {
  if (new Set(names).size === 1) return names[0];
  // "Booking agent: search" and "Booking agent: confirm" are both the "Booking agent".
  let n = 0;
  while (names.every(name => n < name.length && name[n] === names[0][n])) n++;
  return names[0].slice(0, n).match(/^(.*\w)\W+\w*$/)?.[1] ?? "Agent";
}

/** Merge every call into the part of the agent it belongs to, so each part appears once under its caller. */
function agentMap(traces: [Span, number][][]): [Part, number][] {
  type Node = { part: Part; children: Map<string, Node> };
  const roots: Span[] = [];
  const top: Node = { part: undefined!, children: new Map() };
  for (const steps of traces) {
    const stack: [Node, number][] = [];
    for (const [span, depth] of steps) {
      while (stack.length && stack.at(-1)![1] >= depth) stack.pop();
      const caller = stack.at(-1)?.[0];
      const siblings = (caller ?? top).children;
      const key = caller ? `${span.kind}:${span.name}` : "agent";
      if (!caller) roots.push(span);
      let node = siblings.get(key);
      if (!node) {
        node = { part: { ...span, id: caller ? `${caller.part.id}/${key}` : key, calls: [], failures: 0 }, children: new Map() };
        siblings.set(key, node);
      }
      node.part.calls.push(span);
      node.part.failures += Number(span.failed);
      stack.push([node, depth]);
    }
  }
  const result: [Part, number][] = [];
  const walk = (node: Node, depth: number) => {
    result.push([node.part, depth]);
    for (const child of node.children.values()) walk(child, depth + 1);
  };
  for (const root of top.children.values()) {
    root.part.name = sharedName(roots.map(r => r.name));
    walk(root, 0);
  }
  return result;
}

export function Graph({ traces, active, inspect }: {
  traces: [Span, number][][]; active?: Span; inspect: (latest: Span) => void;
}) {
  const [folded, setFolded] = useState(new Set<string>());
  const ordered = useMemo(() => agentMap(traces), [traces]);
  const edges: Edge[] = [];
  const branches = useMemo(() => layout(ordered, folded), [ordered, folded]);
  const nodes: Node[] = branches.map(({span, children, x, depth}) => {
    const collapsed = folded.has(span.id);
    if (!collapsed) for (const child of children) {
      edges.push({ id: child.span.id, source: span.id, target: child.span.id,
        style: { stroke: "#7893ad", strokeWidth: 1.8 },
        type: "smoothstep" });
    }
    return {
      id: span.id, position: { x, y: depth * 148 }, width: 183, height: 94,
      className: `step ${span.kind} ${active && span.calls.includes(active) ? "current" : ""}`,
      ariaLabel: span.name,
      data: { label: <>
        {children.length > 0 && <button className="nodrag fold" aria-label={`${collapsed ? "Expand" : "Collapse"} ${span.name}`}
          onClick={event => {
            event.stopPropagation();
            const next = new Set(folded);
            if (collapsed) next.delete(span.id); else next.add(span.id);
            setFolded(next);
          }}>{collapsed ? "+" : "−"}</button>}
        <small>{span.kind || "other"}</small>
        <strong title={span.name}>{span.name}</strong>
        <small>{span.calls.length === 1 ? "1 call ·" : `${span.calls.length} calls · avg`} {(span.calls.reduce((sum, c) => sum + c.end - c.start, 0) / span.calls.length / 1000).toFixed(1)} ms{span.failures > 0 && <span className="error"> · {span.failures} failed</span>}</small>
      </> }
    };
  });
  function open(id: string) {
    const calls = ordered.find(([part]) => part.id === id)![0].calls;
    inspect(calls.reduce((a, b) => b.start > a.start ? b : a));
  }
  return <div className="graph">
    <ReactFlow nodes={nodes} edges={edges} nodesDraggable={false} nodesConnectable={false}
      fitView fitViewOptions={{ padding: .14, maxZoom: 1.15, minZoom: .5 }} minZoom={.05}
      onlyRenderVisibleElements onNodeClick={(_, node) => open(node.id)}
      zoomOnDoubleClick={false}>
      <Background gap={18} color="#b4c8d9" />
      <Controls showInteractive={false} />
    </ReactFlow>
  </div>;
}
