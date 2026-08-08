import { FindDuplicatesView } from "./duplicates/FindDuplicatesView";
import { useJobNotices } from "./hooks/useJobNotices";

export default function FindDuplicates() {
  useJobNotices();
  return <FindDuplicatesView />;
}
