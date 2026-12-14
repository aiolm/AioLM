import ReactDOM from "react-dom/client";
import Bootstrap from "@/app/Bootstrap";
import { installExternalLinkHandler } from "@/shared/lib/externalLinks";
import "@/styles/index.css";
import "@/styles/app.css";

installExternalLinkHandler();
ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(<Bootstrap />);
