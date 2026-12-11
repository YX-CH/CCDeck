import { ProjectHome } from "./components/ProjectHome";
import { ProjectView } from "./components/ProjectView";
import { useApp } from "./lib/store";
import { TransferHud } from "./components/TransferHud";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/app.css";
import "./styles/workspace.css";

export default function App() {
  const project = useApp((s) => s.project);
  return (
    <div className="app">
      {project ? <ProjectView cwd={project} /> : <ProjectHome />}
      <TransferHud />
    </div>
  );
}
