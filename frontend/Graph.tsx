import { useMemo, useState } from "react";
import { Background, Controls, ReactFlow, type Edge, type Node } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { Span } from "./src";

type Branch = { span: Span; children: Branch[]; depth: number; x: number };

function layout(ordered: [Span, number][], folded: Set<string>) {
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

export function Graph({ ordered, active, inspect, closed = [] }: {
  ordered: [Span, number][]; active: string; inspect: (id: string) => void; closed?: string[];
}) {
  const [folded, setFolded] = useState(() => new Set(closed));
  const edges: Edge[] = [];
  const branches = useMemo(() => layout(ordered, folded), [ordered, folded]);
  const nodes: Node[] = branches.map(({span, children, x, depth}) => {
    const collapsed = folded.has(span.id);
    if (!collapsed) for (const child of children) {
      edges.push({ id: child.span.id, source: span.id, target: child.span.id,
        style: { stroke: child.span.failed ? "#c74350" : "#7893ad", strokeWidth: 1.8 },
        type: "smoothstep" });
    }
    return {
      id: span.id, position: { x, y: depth * 148 }, width: 183, height: 94,
      className: `step ${span.kind} ${span.failed ? "failed" : ""} ${span.id === active ? "current" : ""}`,
      ariaLabel: span.name,
      data: { label: <>
        {children.length > 0 && <button className="nodrag fold" aria-label={`${collapsed ? "Expand" : "Collapse"} ${span.name}`}
          onClick={event => {
            event.stopPropagation();
            const next = new Set(folded);
            if (collapsed) next.delete(span.id); else next.add(span.id);
            setFolded(next);
          }}>{collapsed ? "+" : "−"}</button>}
        <small>{span.kind || "other"}{span.failed && " · failed"}</small>
        <strong title={span.name}>{span.name}</strong>
        <small>{((span.end - span.start) / 1000).toFixed(1)} ms{(!span.gateway || span.gateway.usage_reported) && ` · ${span.input + span.output} tokens`}</small>
      </> }
    };
  });
  return <div className="graph">
    <ReactFlow nodes={nodes} edges={edges} nodesDraggable={false} nodesConnectable={false}
      fitView fitViewOptions={{ padding: .14, maxZoom: 1.15, minZoom: .5 }} minZoom={.05}
      onlyRenderVisibleElements onNodeClick={(_, node) => inspect(node.id)}
      onNodeDoubleClick={(_, node) => inspect(node.id)} zoomOnDoubleClick={false}>
      <Background gap={18} color="#b4c8d9" />
      <Controls showInteractive={false} />
    </ReactFlow>
  </div>;
}
