import { useState } from "react";
import { authClient } from "./authClient";
import { LoginScreen } from "./screens/LoginScreen";
import { SignupScreen } from "./screens/SignupScreen";
import { ProjectsScreen } from "./screens/ProjectsScreen";
import { Builder } from "./screens/Builder";
import type { Project } from "./lib/api";

const blank = <div className="grid min-h-dvh place-items-center bg-background" />;

export default function App() {
  const { data: session, isPending } = authClient.useSession();
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [active, setActive] = useState<{ project: Project; firstPrompt?: string } | null>(null);

  async function signOut() {
    await authClient.signOut();
    setActive(null);
    setMode("login");
  }

  return (
    <div className="min-h-dvh bg-background">
      {isPending ? (
        blank
      ) : !session ? (
        mode === "login" ? (
          <LoginScreen onSignup={() => setMode("signup")} />
        ) : (
          <SignupScreen onLogin={() => setMode("login")} />
        )
      ) : active ? (
        <Builder
          project={active.project}
          firstPrompt={active.firstPrompt}
          onBack={() => setActive(null)}
        />
      ) : (
        <ProjectsScreen
          onOpen={(project, firstPrompt) => setActive({ project, firstPrompt })}
          onSignOut={signOut}
        />
      )}
    </div>
  );
}
