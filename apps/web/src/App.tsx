import { useState } from "react";
import { authClient } from "./authClient";
import { LoginScreen } from "./screens/LoginScreen";
import { SignupScreen } from "./screens/SignupScreen";
import { Landing } from "./screens/Landing";

const blank = <div className="grid min-h-dvh place-items-center bg-background" />;

export default function App() {
  const { data: session, isPending } = authClient.useSession();
  const [mode, setMode] = useState<"login" | "signup">("login");

  async function signOut() {
    await authClient.signOut();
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
      ) : (
        <Landing
          name={session.user.name}
          email={session.user.email}
          onSignOut={signOut}
        />
      )}
    </div>
  );
}
