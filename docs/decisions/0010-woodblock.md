# 0010 · Use the WoodBlock v1 kit for the public reader

[Decision 0012](0012-staged-home.md) supersedes the embedded redirect and initial reader load. [Decision 0013](0013-woodblock-only.md) retires the portable reader and puts citations and searches in the WoodBlock address.

A resident should be able to browse the code without leaving the Town tools menu. Copying Lex into the shell would create two builds of the same reader and two publication paths for the archive.

Use the existing Pages redirect and portable reader in WoodBlock's same-origin frame. Load the shared kit and design settings only when embedded. WoodBlock supplies the header, margins and section navigation. Lex supplies the collection catalog, passage search, editor and source links. Standalone readers keep their own controls and work without the kit.

Only the four public section names cross the bridge. Search terms, draft data and detailed citations stay in Lex. A WoodBlock bookmark restores a section. Copy citation gives the standalone edition link. The same-origin frame assumes trusted Town code. This integration covers the static reader and leaves Railway authentication and publication unchanged.

Test both reader builds per the prototype guide. Run WoodBlock's scripts/lex-test.cjs against the packaged site and check that a copied link opens independently. Under Town standard 7ef85bd, verify the checked Direct Alpha Lex release and its Pages manifest before enabling WoodBlock in production.
