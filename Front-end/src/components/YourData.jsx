import { useState } from "react";
import { ai } from "../lib/ai";
import { deleteMyAccount, exportMyData } from "../lib/data";
import { go } from "../lib/route";
import { Alert } from "./ui";
import { Trash } from "./ui/icons";

// Settings › Your data: download everything Steady keeps about you (one JSON file), or delete the account and all
// of it. Deleting asks you to type DELETE, wipes what the AI remembers about you first, then the account.

function YourData() {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState("");

  async function download() {
    setBusy("export");
    setError("");
    try {
      let memories = null;
      try {
        memories = await ai.memories();
      } catch {
        // the AI server is off: the file says so
      }
      const data = await exportMyData(memories);
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `steady-data-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setError(`Couldn't gather your data: ${err.message}`);
    } finally {
      setBusy("");
    }
  }

  async function remove(e) {
    e.preventDefault();
    if (confirm !== "DELETE") return;
    setBusy("delete");
    setError("");
    try {
      try {
        await ai.forgetEverything();
      } catch (err) {
        throw new Error(`the AI server couldn't forget what it remembers about you (${err.message}). Try again when it's on`);
      }
      await deleteMyAccount();
      go("login");
    } catch (err) {
      setError(`Couldn't delete your account: ${err.message}.`);
      setBusy("");
    }
  }

  return (
    <>
      {error && <Alert>{error}</Alert>}
      <div className="cal-part">
        <h4 className="cal-h">Download my data</h4>
        <p>Everything Steady keeps about you, in one file: profile, calendar, tasks, journal, chats, goals, focus time,
          suggestions, feedback, and what the AI remembers.</p>
        <button type="button" className="btn surface" style={{ alignSelf: "flex-start" }} onClick={download} disabled={busy !== ""}>
          {busy === "export" ? "Gathering your data…" : "Download my data"}
        </button>
      </div>
      <form className="cal-part" onSubmit={remove}>
        <h4 className="cal-h">Delete my account</h4>
        <p>Deletes your account and everything above, for good. This can't be undone.</p>
        <div className="field">
          <label htmlFor="confirm-delete">Type DELETE to confirm</label>
          <input id="confirm-delete" className="inp" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="off" />
        </div>
        <button type="submit" className="btn orange" style={{ alignSelf: "flex-start" }} disabled={confirm !== "DELETE" || busy !== ""}>
          <Trash width={18} height={18} /> {busy === "delete" ? "Deleting…" : "Delete my account"}
        </button>
      </form>
    </>
  );
}

export default YourData;
