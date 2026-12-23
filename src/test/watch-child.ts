import { readFileSync } from "node:fs";
import { join } from "node:path";

// The parent may read ready as soon as it exists. Check the vulnerable
// instant inside the child so a direct open of ready fails deterministically.
export const perlWatchMarker = `
sub mark {
  my ($name) = @_;
  my $tmp = "$name.$$.tmp";
  open(my $f, ">", $tmp) or die;
  die "ready visible before PID" if $name eq "ready" && -e $name;
  print $f $$ or die;
  close $f or die;
  rename($tmp, $name) or die;
}
`;

export function readReadyPid(dir: string): number {
  const raw = readFileSync(join(dir, "ready"), "utf8");
  const pid = Number(raw);
  // Number("") is 0, which would probe the process group instead of our child.
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff || String(pid) !== raw) {
    throw new Error("Invalid watch child PID");
  }
  return pid;
}
