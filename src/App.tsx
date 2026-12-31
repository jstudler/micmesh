import { HostPage } from "./pages/HostPage";
import { HomePage } from "./pages/HomePage";
import { JoinPage } from "./pages/JoinPage";
import { usePathname } from "./router";
import { normalizeCode } from "../shared/protocol";

function App() {
  const path = usePathname();
  if (path === "/host") return <HostPage />;
  const join = path.match(/^\/join\/([^/]+)\/?$/);
  if (join) {
    const code = normalizeCode(decodeURIComponent(join[1]));
    return <JoinPage key={code} code={code} />;
  }
  return <HomePage />;
}

export default App;
