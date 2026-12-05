import { A, Route, Router } from "@solidjs/router";
import type { ParentProps } from "solid-js";
import Agent from "./pages/Agent";
import Agents from "./pages/Agents";
import EvalRun from "./pages/EvalRun";
import Evals from "./pages/Evals";

function Shell(p: ParentProps) {
  return (
    <div class="shell">
      <header class="topbar">
        <A href="/" class="brand" end>
          <svg viewBox="0 0 32 32" width="22" height="22" aria-hidden="true"><path d="M16 2l12 7v14l-12 7L4 23V9z" fill="none" stroke="currentColor" stroke-width="2" /><path d="M10 11l3 10l3-7l3 7l3-10" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" /></svg>
          <span>WrathPlus <b>Console</b></span>
        </A>
        <nav class="topnav">
          <A href="/" end activeClass="on">Agents</A>
          <A href="/evals" activeClass="on">Evals</A>
        </nav>
      </header>
      <main>{p.children}</main>
    </div>
  );
}

export default function App() {
  return (
    <Router root={Shell}>
      <Route path="/" component={Agents} />
      <Route path="/agents/:id" component={Agent} />
      <Route path="/evals" component={Evals} />
      <Route path="/evals/:id" component={EvalRun} />
    </Router>
  );
}
