import { data, Form, useActionData, useSearchParams } from "react-router";
import { requireSameOrigin, safeBack, signIn } from "../lib/session.server.js";
import { isRole, isStaffId, ROLE_LABEL, ROLES } from "../lib/staff.js";

export function meta() {
  return [{ title: "Sign in to the back office" }];
}

export async function action({ request }: { request: Request }) {
  requireSameOrigin(request);
  const form = await request.formData();
  const staffId = String(form.get("staffId") ?? "").trim();
  const role = String(form.get("role") ?? "");
  if (!isStaffId(staffId) || !isRole(role)) return data({ error: "Enter a name of letters, digits, - or _, and choose a role." }, { status: 400 });
  return signIn(request, { staffId, role }, safeBack(new URL(request.url).searchParams.get("back")));
}

export default function SignIn() {
  const result = useActionData<typeof action>();
  const [params] = useSearchParams();
  return (
    <main>
      <h1>Sign in to the back office</h1>
      <p className="muted">Test mode only. Real staff sign-in with a passkey replaces this before live mode.</p>
      {result?.error ? (
        <div className="banner danger" role="alert">
          <span>{result.error}</span>
        </div>
      ) : null}
      <Form method="post" action={`/sign-in?${params.toString()}`} className="card">
        <label className="field">
          <span>Your name</span>
          <input className="input" name="staffId" required autoComplete="username" />
        </label>
        <label className="field">
          <span>Your role</span>
          <select name="role" required defaultValue="">
            <option value="" disabled>
              Choose one
            </option>
            {ROLES.map((role) => (
              <option key={role} value={role}>
                {ROLE_LABEL[role]}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" className="btn btn-primary btn-block">
          Sign in
        </button>
      </Form>
    </main>
  );
}
