/** Says where the result will be emailed, and asks for an address if the account has none. */
import { useEffect, useState } from "react";
import { getToken } from "./useTelemetry";

const SAVED = "tvResultsEmail";

export function ResultsEmail({ sessionId }: { sessionId: string }) {
  const [to, setTo] = useState<string | null | undefined>(undefined);
  const [typed, setTyped] = useState("");
  const [error, setError] = useState("");

  async function call(email?: string) {
    const res = await fetch(`/api/verify/sessions/${sessionId}/email`, {
      method: email ? "POST" : "GET",
      headers: { Authorization: "Bearer " + getToken(), "Content-Type": "application/json" },
      body: email ? JSON.stringify({ email }) : undefined,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.message || "Could not save the email");
    return body as { resultsTo: string | null; canSet: boolean };
  }

  useEffect(() => {
    let alive = true;
    setTo(undefined);
    (async () => {
      let answer = await call();
      const saved = localStorage.getItem(SAVED);
      if (!answer.resultsTo && answer.canSet && saved) answer = await call(saved);
      if (alive) setTo(answer.resultsTo);
    })().catch(() => {});
    return () => { alive = false; };
  }, [sessionId]);

  if (to === undefined) return null;
  if (to) return <p className="tv-mail">Results by email to {to} after each session.</p>;
  return (
    <form
      className="tv-mail"
      onSubmit={(e) => {
        e.preventDefault();
        setError("");
        call(typed.trim()).then((a) => { localStorage.setItem(SAVED, typed.trim()); setTo(a.resultsTo); }).catch((x) => setError(x.message));
      }}
    >
      <label htmlFor="tv-email">Add your email to get the results</label>
      <div>
        <input id="tv-email" type="email" required autoComplete="email" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="name@gmail.com" />
        <button type="submit" className="tv-btn">Save</button>
      </div>
      {error ? <p className="tv-warn">{error}</p> : null}
    </form>
  );
}
