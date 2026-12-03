import { Avatar, Box, Logo, ThemeToggle } from "../ui";
import { ChartBar, Gear, Users } from "../ui/icons";
import { useIsPhone } from "../../lib/useIsPhone";

// The header bar: logo | date | theme | study groups | weekly review | settings | avatar. Phones get the compact version.
// On a phone it's always compact (no date or avatar), on every page that uses it.
function AppHeader({ profile, compact: asked = false }) {
  const compact = useIsPhone() || asked;
  const today = new Date();
  const date = today.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" }).toUpperCase().replace(",", "");
  return (
    <Box as="header" className="app-header slam">
      <Logo short={compact} />
      <span className="spacer" />
      {!compact && <span className="tag fill-blue date-tag" aria-label={`Today is ${today.toLocaleDateString([], { dateStyle: "full" })}`}>{date}</span>}
      <ThemeToggle />
      <a className="btn icon-btn surface" href="#/groups" aria-label="Study groups" title="Study groups"><Users /></a>
      <a className="btn icon-btn surface" href="#/review" aria-label="Weekly review" title="Weekly review"><ChartBar /></a>
      <a className="btn icon-btn surface" href="#/settings" aria-label="Settings"><Gear /></a>
      {!compact && <Avatar name={profile?.first_name} />}
    </Box>
  );
}

export default AppHeader;
