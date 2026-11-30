import { Suspense, useState } from "react";
import { authClient } from "./authClient";
import { LoginScreen } from "./screens/LoginScreen";
import { SignupScreen } from "./screens/SignupScreen";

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
        <Suspense fallback={blank}>
          <div className="text-center mt-20">
            <h1 className="text-2xl font-bold">Signed in</h1>
            <p className="mt-4 text-muted-foreground">
              {session.user?.email}
            </p>
            <button
              onClick={signOut}
              className="mt-6 rounded-md bg-primary px-6 py-3 text-sm font-medium text-primary-foreground hover:bg-primary/80"
            >
              Sign out
            </button>
          </div>
        </Suspense>
      )}
    </div>
  );
}
