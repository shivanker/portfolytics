import Link from "next/link";
import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/security/auth";
import { signUpPolicy } from "@/lib/security/config";
import { LoginForm } from "@/components/LoginForm";
import { AuthPage, EncryptionNote } from "@/components/auth/AuthPage";

export const dynamic = "force-dynamic";

export default async function LoginPage() {
  const user = await getCurrentUser();
  if (user) redirect("/");
  const signUpOpen = signUpPolicy().mode !== "closed";

  return (
    <AuthPage
      title="Sign in"
      intro={<EncryptionNote />}
      footer={
        <div className="space-y-2">
          <p>
            Forgot your password?{" "}
            <Link className="font-medium text-teal underline" href="/recover">
              Use your recovery code
            </Link>
          </p>
          {signUpOpen ? (
            <p>
              New here?{" "}
              <Link className="font-medium text-teal underline" href="/signup">
                Create an account
              </Link>
            </p>
          ) : null}
        </div>
      }
    >
      <LoginForm />
    </AuthPage>
  );
}
