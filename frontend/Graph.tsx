import { useMemo, useState, type RefObject } from "react";
import { Background, Controls, ReactFlow, type Edge, type Node, type Viewport } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { time, title, type Span } from "./Trace";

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

/** Merge every call into the part of the agent it belongs to, so each part appears once under its caller. */
function agentMap(traces: [Span, number][][]): [Part, number][] {
  type Node = { part: Part; children: Map<string, Node> };
  const top: Node = { part: undefined!, children: new Map() };
  for (const steps of traces) {
    const stack: [Node, number][] = [];
    for (const [span, depth] of steps) {
      while (stack.length && stack.at(-1)![1] >= depth) stack.pop();
      const caller = stack.at(-1)?.[0];
      const siblings = (caller ?? top).children;
      const key = `${span.kind}:${encodeURIComponent(title(span))}`;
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
  for (const root of top.children.values()) walk(root, 0);
  return result;
}

export type GraphView = { folded?: Set<string>; viewport?: Viewport };

export function Graph({ traces, active, inspect, saved }: {
  traces: [Span, number][][]; active?: Span; inspect: (call: Span) => void; saved?: RefObject<GraphView>;
}) {
  const [folded, setFolded] = useState(() => saved?.current.folded ?? new Set<string>());
  const [viewport] = useState(() => saved?.current.viewport);
  const ordered = useMemo(() => agentMap(traces), [traces]);
  const edges: Edge[] = [];
  const branches = useMemo(() => layout(ordered, folded), [ordered, folded]);
  const nodes: Node[] = branches.map(({span, children, x, depth}) => {
    const collapsed = folded.has(span.id);
    const calls = span.calls;
    if (!collapsed) for (const child of children) {
      edges.push({ id: child.span.id, source: span.id, target: child.span.id,
        style: { stroke: child.span.failures ? "#be3646" : "#7893ad", strokeWidth: 1.8 },
        type: "smoothstep" });
    }
    return {
      id: span.id, position: { x, y: depth * 148 }, width: 183, height: 94,
      className: `step ${span.kind} ${span.failures ? "failed" : ""} ${active && span.calls.includes(active) ? "current" : ""}`,
      ariaLabel: title(span),
      data: { label: <>
        {children.length > 0 && <button className="nodrag fold" aria-label={`${collapsed ? "Expand" : "Collapse"} ${title(span)}`}
          onClick={event => {
            event.stopPropagation();
            const next = new Set(folded);
            if (collapsed) next.delete(span.id); else next.add(span.id);
            if (saved) saved.current.folded = next;
            setFolded(next);
          }}>{collapsed ? "+" : "−"}</button>}
        {calls.length > 1 && <select className="nodrag calls" aria-label={`Inspect ${title(span)} call`} value=""
          onClick={event => event.stopPropagation()} onChange={event => inspect(calls[Number(event.target.value)])}>
          <option value="" disabled>Calls</option>
          {calls.map((call, i) => <option key={i} value={i}>
            {i + 1}. {new Date(call.start / 1000).toLocaleTimeString()} · {time(call.end - call.start)}{call.failed && " · Failed"}
          </option>)}
        </select>}
        <small>{span.kind || "other"}</small>
        <strong title={title(span)}>{title(span)}</strong>
        <small>{span.calls.length === 1 ? "1 call ·" : `${span.calls.length} calls · avg`} {time(span.calls.reduce((sum, c) => sum + c.end - c.start, 0) / span.calls.length)}{span.failures > 0 && <span className="error"> · {span.failures} failed</span>}</small>
      </> }
    };
  });
  function open(id: string) {
    const calls = ordered.find(([part]) => part.id === id)![0].calls;
    inspect(calls.reduce((a, b) => b.start > a.start ? b : a));
  }
  return <div className="graph" onKeyDown={event => {
    const node = (event.target as HTMLElement).closest<HTMLElement>(".react-flow__node");
    if (node === event.target && node?.dataset.id && ["Enter", " "].includes(event.key)) { event.preventDefault(); open(node.dataset.id); }
  }}>
    <ReactFlow nodes={nodes} edges={edges} nodesDraggable={false} nodesConnectable={false}
      defaultViewport={viewport} fitView={!viewport} fitViewOptions={{ padding: .14, maxZoom: 1.15, minZoom: .5 }} minZoom={.05}
      onMoveEnd={(_, next) => { if (saved) saved.current.viewport = next; }}
      onlyRenderVisibleElements onNodeClick={(_, node) => open(node.id)}
      zoomOnDoubleClick={false}>
      <Background gap={18} color="#b4c8d9" />
      <Controls showInteractive={false} />
    </ReactFlow>
  </div>;
}
