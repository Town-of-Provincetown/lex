# 0012 · Render Home before starting the embedded public reader

[Decision 0013](0013-woodblock-only.md) retires the portable reader. A failed request now offers another try.

The Pages redirect required Woodblock to fetch a 5.9 MB portable reader and prepare every collection before displaying the introduction. Delaying the progress indicator alone would still leave an empty screen.

Build the Pages entry from the same Home markup, styles and navigation bridge as standalone Lex. Serve it directly in the Woodblock frame. Start the versioned reader script after a paint opportunity or immediately on a request for another section. The script contains the edition data and builds the indexes locally. Its integrity digest binds it to the entry. Figures load separately. This supersedes the embedded redirect in decision 0010.

Early navigation keeps the latest requested hash. A one-second wait exposes a direct link, and a failed reader request offers the portable document immediately on demand. Each file is checked at publication. Standalone URLs, offline copies, hosted authentication and the staff-only module remain independent of this staging step.

Run Woodblock’s lex-startup.cjs, lex-test.cjs and structure-test.cjs against a fresh Pages build. Test with a stalled reader, a stalled entry, a failed reader and an edition citation. Measure Home and full reader readiness separately.
