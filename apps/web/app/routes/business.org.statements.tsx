import { randomUUID } from "node:crypto";
import { data, Form, Link, type MetaArgs, useLoaderData, useOutletContext, useRevalidator } from "react-router";
import { api } from "../lib/api.server.js";
import { etb } from "../lib/business.js";
import { membershipOf } from "../lib/business.server.js";
import { birr, problemMessage, whenText } from "../lib/format.js";
import { metaMessages, useLang, useMessages } from "../lib/lang.js";
import { langOf } from "../lib/lang.server.js";
import { requireUser, throwIfSignedOut } from "../lib/session.server.js";
import { type ExportRecord, mayExport, PRESETS, periodOf, presetPeriod, type Statement } from "../lib/statement.js";
import type { OrgOutlet } from "./business.org.js";

/**
 * An organisation's statements (ADR 0006, section 4): a period's deals and the movements of its money, with each
 * account's totals from the ledger, and the files to download. For owners, admins and finance members; every download
 * is recorded, and the record is shown here.
 */

export function meta({ matches }: MetaArgs) {
  return [{ title: metaMessages(matches).business.tabs.statements }];
}

export async function loader({ request, params }: { request: Request; params: { org?: string } }) {
  const caller = await requireUser(request);
  const lang = langOf(request);
  const org = await membershipOf(request, caller, params.org ?? "");
  // Someone who may not see statements is not shown the page: the API would refuse it.
  if (!mayExport(org.role)) throw data("Not found", { status: 404 });
  const url = new URL(request.url);
  const asked = url.searchParams.has("from") || url.searchParams.has("to");
  const chosen = periodOf(url.searchParams.get("from"), url.searchParams.get("to"));
  const period = chosen ?? presetPeriod("thisMonth", Date.now());
  const query = new URLSearchParams(period).toString();
  const [statement, exports] = await Promise.all([
    api<Statement>("GET", `/v1/orgs/${org.id}/statement?${query}`, { user: caller }),
    api<readonly ExportRecord[]>("GET", `/v1/orgs/${org.id}/exports`, { user: caller }),
  ]);
  if (!statement.ok) await throwIfSignedOut(request, statement.problem);
  if (!statement.ok) throw data(problemMessage(statement.problem.code, lang), { status: statement.problem.status });
  const problem = url.searchParams.get("problem");
  return {
    statement: statement.value,
    exports: exports.ok ? exports.value : [],
    badPeriod: asked && chosen === null,
    problem: problem === null ? null : problemMessage(problem, lang),
    // One key for each file, made each time the page is shown: sending the same form twice records one download.
    keys: { deals: randomUUID(), movements: randomUUID() },
    now: Date.now(),
  };
}

export default function Statements() {
  const { statement, exports, badPeriod, problem, keys, now } = useLoaderData<typeof loader>();
  const { org } = useOutletContext<OrgOutlet>();
  const lang = useLang();
  const t = useMessages().business.statements;
  const here = `/business/${org.id}/statements`;
  // A download leaves this page as it is: shortly after one is sent, the page reads again, so its list shows it and the
  // next download carries a key of its own (one key per download, never two downloads under one).
  const { revalidate } = useRevalidator();
  const downloaded = () => {
    window.setTimeout(() => void revalidate(), 1_500);
  };

  return (
    <>
      <h2>{t.title}</h2>
      <p className="muted">{t.intro}</p>
      {badPeriod ? (
        <div className="banner danger" role="alert">
          <span>{t.badPeriod}</span>
        </div>
      ) : null}
      {problem !== null ? (
        <div className="banner danger" role="alert" data-problem>
          <span>{problem}</span>
        </div>
      ) : null}

      <Form method="get" className="card" aria-label={t.periodLegend}>
        <div className="row">
          <label className="field">
            <span>{t.from}</span>
            <input className="input" type="date" name="from" defaultValue={statement.from} required />
          </label>
          <label className="field">
            <span>{t.to}</span>
            <input className="input" type="date" name="to" defaultValue={statement.to} required />
          </label>
        </div>
        <small className="muted">{t.periodHint}</small>
        <div className="row-between">
          <p className="small">
            {PRESETS.map((preset, n) => (
              <span key={preset}>
                {n > 0 ? " · " : null}
                <Link to={`${here}?${new URLSearchParams(presetPeriod(preset, now)).toString()}`}>{t.preset[preset]}</Link>
              </span>
            ))}
          </p>
          <button type="submit" className="btn">
            {t.show}
          </button>
        </div>
      </Form>

      <section className="card" data-statement data-period={`${statement.from}..${statement.to}`}>
        <h3>{t.periodHeading(statement.from, statement.to)}</h3>
        <p className="small muted">
          <span data-count="deals">{t.dealsMade(statement.deals)}</span> · <span data-count="movements">{t.movements(statement.movements)}</span>
        </p>
        <table className="table">
          <thead>
            <tr>
              <th scope="col">{t.account}</th>
              <th scope="col" className="num">
                {t.added}
              </th>
              <th scope="col" className="num">
                {t.takenOut}
              </th>
            </tr>
          </thead>
          <tbody>
            {statement.totals.map((total) => (
              <tr key={total.account} data-total={total.account}>
                <th scope="row">
                  {t.accounts[total.account].name}
                  <div className="small muted">{t.accounts[total.account].hint}</div>
                </th>
                <td className="num" data-label={t.added} data-credit>
                  {birr(etb(total.credit))}
                </td>
                <td className="num" data-label={t.takenOut} data-debit>
                  {birr(etb(total.debit))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="card">
        <h3>{t.downloadHeading}</h3>
        <p className="small muted">{t.downloadNote}</p>
        <div className="row">
          {(["deals", "movements"] as const).map((kind) => (
            <Form key={kind} method="post" action={`${here}/export`} reloadDocument onSubmit={downloaded}>
              <input type="hidden" name="kind" value={kind} />
              <input type="hidden" name="from" value={statement.from} />
              <input type="hidden" name="to" value={statement.to} />
              <input type="hidden" name="idempotencyKey" value={keys[kind]} />
              <button type="submit" className="btn" data-download={kind}>
                {t.download[kind]}
              </button>
            </Form>
          ))}
        </div>
      </section>

      <section>
        <h3>{t.historyHeading}</h3>
        {exports.length === 0 ? (
          <p className="muted card">{t.noHistory}</p>
        ) : (
          <ul className="list" data-exports>
            {exports.map((record) => (
              <li key={record.id} className="list-row" data-export={record.kind}>
                <div>
                  <strong>{t.kind[record.kind]}</strong>
                  <div className="small muted">
                    {t.periodHeading(record.from, record.to)} · {t.rows(record.rows)}
                  </div>
                </div>
                <div className="small muted">
                  <span data-export-by>{record.by}</span>
                  <div>{whenText(record.madeAt, lang)}</div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
