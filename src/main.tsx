import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { OfflineIndicator } from "./offline/OfflineIndicator";
import { startOffline } from "./offline/register";
import "./styles.css";
import "./host.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
    <OfflineIndicator />
  </React.StrictMode>,
);

startOffline();
