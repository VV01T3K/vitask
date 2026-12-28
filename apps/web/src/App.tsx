import { createPortal } from "react-dom";
import { Toaster } from "sonner";

import { Connect, ConnectSignIn } from "./components/Connect.tsx";
import { Dashboard } from "./components/Dashboard.tsx";
import { Landing } from "./components/Landing.tsx";
import { toastHost } from "./components/ui.tsx";
import { usePath } from "./lib/router.ts";
import { useTheme } from "./lib/theme.ts";

function page(path: string) {
  if (path.startsWith("/dashboard")) return <Dashboard />;
  if (path === "/connect/sign-in") return <ConnectSignIn />;
  if (path === "/connect") return <Connect />;
  return <Landing />;
}

export function App() {
  const path = usePath();
  const [theme] = useTheme();
  return (
    <>
      {page(path)}
      {createPortal(
        <Toaster
          duration={5000}
          mobileOffset={{ bottom: 16, left: 16, right: 16 }}
          offset={{ bottom: 24, left: 24 }}
          position="bottom-left"
          theme={theme}
          toastOptions={{ classNames: { toast: "vitask-sonner-toast" }, unstyled: true }}
          visibleToasts={4}
        />,
        toastHost,
      )}
    </>
  );
}
