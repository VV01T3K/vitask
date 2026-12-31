import "./styles.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App.tsx";
import { registerServiceWorker } from "./lib/notifications.ts";
import { ClientProvider, createClient } from "./state/client.tsx";

registerServiceWorker();
const client = createClient();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ClientProvider client={client}>
      <App />
    </ClientProvider>
  </StrictMode>,
);
