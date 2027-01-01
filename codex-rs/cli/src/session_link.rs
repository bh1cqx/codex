use std::fmt::Write as _;
use std::num::NonZeroUsize;

use crate::sessions_cmd::current_session_id;
use clap::Args;
use codex_protocol::ThreadId;
use codex_tui::SavedSessionTarget;
use codex_tui::SavedTranscriptSelection;
use url::Url;

#[derive(Debug, Args)]
#[group(required = current_session_id().is_none(), multiple = false)]
pub(super) struct SessionLinkTarget {
    /// Session UUID or exact name. Defaults to the current session inside a session shell.
    #[arg(value_name = "SESSION")]
    pub(super) session: Option<String>,

    /// Use a copied CCX session, saved side-chat or turn link on the selected daemon.
    #[arg(long, value_name = "URL")]
    pub(super) from_link: Option<String>,
}

impl SessionLinkTarget {
    pub(super) fn resolve(&mut self) -> anyhow::Result<(SavedSessionTarget<'_>, Option<String>)> {
        if let Some(url) = &self.from_link {
            let link = from_url(url)?;
            return Ok((
                SavedSessionTarget::Linked {
                    main: link.main,
                    side: link.side,
                },
                link.turn,
            ));
        }
        if self.session.is_none() {
            self.session = current_session_id();
        }
        let session = self
            .session
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("A session or --from-link is required."))?;
        Ok((SavedSessionTarget::NameOrId(session), None))
    }
}

pub(super) struct SessionLink {
    pub(super) main: ThreadId,
    pub(super) side: Option<ThreadId>,
    turn: Option<String>,
}

pub(super) fn resume_target(
    url: Option<&str>,
    session: &mut Option<String>,
    prompt: &mut Option<String>,
) -> anyhow::Result<Option<(ThreadId, Option<ThreadId>)>> {
    let Some(url) = url else { return Ok(None) };
    let link = from_url(url)?;
    if let Some(first) = session.replace(link.side.unwrap_or(link.main).to_string()) {
        anyhow::ensure!(
            prompt.is_none(),
            "Resume with --from-link accepts one initial prompt."
        );
        *prompt = Some(first);
    }
    Ok(Some((link.main, link.side)))
}

impl SessionLink {
    pub(super) fn selected_turn<'a>(
        &'a self,
        turn: Option<&'a str>,
    ) -> Result<Option<&'a str>, clap::Error> {
        if self.turn.is_some() && turn.is_some() {
            return Err(clap::Error::raw(
                clap::error::ErrorKind::ArgumentConflict,
                "The copied link already selects a turn. Omit --turn.",
            ));
        }
        Ok(self.turn.as_deref().or(turn))
    }

    pub(super) fn selection<'a>(
        &'a self,
        last_turns: Option<NonZeroUsize>,
        turn: Option<&'a str>,
    ) -> Result<SavedTranscriptSelection<'a>, clap::Error> {
        if self.turn.is_some() && last_turns.is_some() {
            return Err(clap::Error::raw(
                clap::error::ErrorKind::ArgumentConflict,
                "The copied link already selects a turn. Omit --last-turns.",
            ));
        }
        SavedTranscriptSelection::new(last_turns, self.selected_turn(turn)?)
            .map_err(|message| clap::Error::raw(clap::error::ErrorKind::InvalidValue, message))
    }
}

fn session_id(value: &str) -> Option<ThreadId> {
    let id = ThreadId::from_string(value).ok()?;
    id.to_string().eq_ignore_ascii_case(value).then_some(id)
}

pub(super) fn from_url(text: &str) -> anyhow::Result<SessionLink> {
    parse(text).ok_or_else(|| anyhow::anyhow!("Expected a copied CCX session or turn link."))
}

fn web_url(text: &str) -> Option<Url> {
    let (scheme, _) = text.split_once("://")?;
    if !(scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
        || text.contains('\\')
        || text.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return None;
    }
    let url = Url::parse(text).ok()?;
    (url.has_host() && url.username().is_empty() && url.password().is_none()).then_some(url)
}

pub(super) fn page_address(text: &str) -> anyhow::Result<Url> {
    let mut url = web_url(text).ok_or_else(|| {
        anyhow::anyhow!("Expected an absolute HTTP or HTTPS page address without credentials.")
    })?;
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

/// Reuse the fixed page portion while exporting session URLs.
pub(super) struct SessionLinkWriter {
    url: String,
    prefix_len: usize,
}

impl SessionLinkWriter {
    pub(super) fn new(page: &Url) -> Self {
        let mut prefix = page.clone();
        prefix.query_pairs_mut().append_pair("thread", "");
        let mut url: String = prefix.into();
        let prefix_len = url.len();
        url.reserve(uuid::fmt::Hyphenated::LENGTH);
        Self { url, prefix_len }
    }

    pub(super) fn link(&mut self, id: uuid::Uuid) -> &str {
        self.url.truncate(self.prefix_len);
        self.url.push_str(
            id.as_hyphenated()
                .encode_lower(&mut uuid::Uuid::encode_buffer()),
        );
        &self.url
    }

    pub(super) fn side_link(&mut self, parent: ThreadId, child: ThreadId) -> std::io::Result<&str> {
        if parent == child {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "Invalid side-chat ID.",
            ));
        }
        self.url.truncate(self.prefix_len);
        write!(self.url, "{parent}&side={child}").expect("writing UUIDs to a String");
        Ok(&self.url)
    }
}

fn session_url(page: &Url, main: ThreadId, side: Option<ThreadId>) -> Url {
    let mut url = page.clone();
    {
        let mut params = url.query_pairs_mut();
        params.append_pair("thread", &main.to_string());
        if let Some(side) = side {
            params.append_pair("side", &side.to_string());
        }
    }
    url
}

fn empty_turn_id(id: &str) -> bool {
    id.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
        .is_empty()
}

pub(super) struct TurnLinkWriter {
    url: String,
    prefix_len: usize,
}

impl TurnLinkWriter {
    pub(super) fn new(page: &Url, main: ThreadId, side: Option<ThreadId>) -> Self {
        let mut url = session_url(page, main, side);
        url.query_pairs_mut().append_pair("focusTurn", "");
        let url: String = url.into();
        let prefix_len = url.len();
        Self { url, prefix_len }
    }

    pub(super) fn link(&mut self, turn: &str) -> std::io::Result<&str> {
        if turn.chars().take(513).count() > 512
            || turn.chars().any(char::is_control)
            || empty_turn_id(turn)
        {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "This saved turn ID cannot be opened in the Command Center.",
            ));
        }
        self.url.truncate(self.prefix_len);
        self.url
            .extend(url::form_urlencoded::byte_serialize(turn.as_bytes()));
        Ok(&self.url)
    }
}

fn parse(text: &str) -> Option<SessionLink> {
    let url = web_url(text)?;
    if url.fragment().is_some() {
        return None;
    }
    let (mut main, mut side, mut turn) = (None, None, None);
    let mut session_view = false;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "thread" if main.is_none() => main = Some(session_id(&value)?),
            "side" if side.is_none() => side = Some(session_id(&value)?),
            "focusTurn" if turn.is_none() => turn = Some(value.into_owned()),
            "view" if !session_view && value == "session" => session_view = true,
            _ => return None,
        }
    }
    let main = main?;
    if side == Some(main) || turn.as_deref().is_some_and(empty_turn_id) {
        return None;
    }
    Some(SessionLink { main, side, turn })
}

#[cfg(test)]
mod tests {
    use super::*;

    const MAIN: &str = "00000000-0000-4000-8000-000000000001";
    const SIDE: &str = "00000000-0000-4000-8000-000000000002";

    #[test]
    fn exported_session_links_match_standard_urls_across_pages_and_ids() -> anyhow::Result<()> {
        for page in [
            "https://ccx.example",
            "http://localhost:8081/a%2Fb/?filter=old#here",
            "https://bücher.example/多/%5Centry",
        ] {
            let page = page_address(page)?;
            let mut writer = SessionLinkWriter::new(&page);
            for id in [
                uuid::Uuid::nil(),
                uuid::Uuid::from_u128(u128::MAX),
                uuid::Uuid::from_u128(1),
            ] {
                assert_eq!(
                    writer.link(id),
                    session_url(&page, ThreadId::from_u128(id.as_u128()), None).as_str()
                );
            }
        }
        Ok(())
    }

    #[test]
    fn linked_resume_selects_the_conversation_and_keeps_one_prompt() {
        for (params, target, side) in [
            (format!("thread={MAIN}"), MAIN, None),
            (
                format!("thread={MAIN}&side={SIDE}&focusTurn=old"),
                SIDE,
                Some(SIDE),
            ),
        ] {
            let url = format!("https://ccx.example/?{params}");
            let mut session = Some("Continue the review".into());
            let mut prompt = None;
            let (main, child) = resume_target(Some(&url), &mut session, &mut prompt)
                .unwrap()
                .unwrap();
            assert_eq!(main.to_string(), MAIN);
            assert_eq!(child.map(|id| id.to_string()).as_deref(), side);
            assert_eq!(session.as_deref(), Some(target));
            assert_eq!(prompt.as_deref(), Some("Continue the review"));
        }
        let url = format!("https://ccx.example/?thread={MAIN}");
        assert!(
            resume_target(Some(&url), &mut Some("one".into()), &mut Some("two".into())).is_err()
        );
        let mut literal = Some(url.clone());
        assert!(
            resume_target(None, &mut literal, &mut None)
                .unwrap()
                .is_none()
        );
        assert_eq!(literal.as_deref(), Some(url.as_str()));
    }

    #[test]
    fn generated_turn_urls_round_trip_without_page_state() {
        let page =
            page_address("https://ccx.example:8443/console/?thread=old&token=sample#token=sample")
                .unwrap();
        let main = session_id(MAIN).unwrap();
        for side in [None, session_id(SIDE)] {
            let mut links = TurnLinkWriter::new(&page, main, side);
            for turn in ["turn 04/notes?tag=one&next#read+λ", "a", "x %2F~*"] {
                let url = links.link(turn).unwrap();
                let mut expected = session_url(&page, main, side);
                expected.query_pairs_mut().append_pair("focusTurn", turn);
                assert_eq!(url, expected.as_str());
                assert_eq!(expected.path(), "/console/");
                assert_eq!(expected.port(), Some(8443));
                assert!(!url.contains("sample"));
                let link = from_url(url).unwrap();
                assert_eq!(
                    (link.main, link.side, link.turn.as_deref()),
                    (main, side, Some(turn))
                );
            }
        }
        let mut links = TurnLinkWriter::new(&page, main, None);
        assert!(links.link("\u{feff} ").is_err());
        assert!(links.link("line\nbreak").is_err());
        assert!(links.link(&"🜁".repeat(512)).is_ok());
        assert!(links.link(&"🜁".repeat(513)).is_err());
        for invalid in [
            "/console",
            "file:///console",
            "https://name:secret@ccx.example/",
            "https://ccx.example/\\entry",
        ] {
            assert!(page_address(invalid).is_err());
        }
    }

    #[test]
    fn parses_copied_turn_links_and_preserves_opaque_ids() {
        let start = format!("https://ccx.example/?thread={MAIN}");
        let turn = "focusTurn=turn+04%2Fnotes%3Ftag%3Done%26next%23read%2B%CE%BB";
        for (url, side) in [
            (format!("{start}&{turn}"), None),
            (
                format!("{start}&side={SIDE}&{turn}&view=session"),
                Some(SIDE),
            ),
        ] {
            let link = parse(&url).expect("turn link");
            assert_eq!(link.main.to_string(), MAIN);
            assert_eq!(link.side.map(|id| id.to_string()).as_deref(), side);
            assert_eq!(
                link.selection(None, None).unwrap(),
                SavedTranscriptSelection::Turn("turn 04/notes?tag=one&next#read+λ"),
            );
            for (last, turn) in [(NonZeroUsize::new(1), None), (None, Some("other"))] {
                assert_eq!(
                    link.selection(last, turn).unwrap_err().kind(),
                    clap::error::ErrorKind::ArgumentConflict,
                );
            }
        }
    }

    #[test]
    fn session_links_accept_the_usual_export_selection() {
        for (suffix, side) in [
            ("".to_string(), None),
            (format!("&side={SIDE}&view=session"), Some(SIDE)),
        ] {
            let url = format!("https://ccx.example/?thread={MAIN}{suffix}");
            let link = parse(&url).expect("session link");
            assert_eq!(link.main.to_string(), MAIN);
            assert_eq!(link.side.map(|id| id.to_string()).as_deref(), side);
            assert_eq!(
                link.selection(None, None).unwrap(),
                SavedTranscriptSelection::All
            );
            let count = NonZeroUsize::new(2).unwrap();
            assert_eq!(
                link.selection(Some(count), None).unwrap(),
                SavedTranscriptSelection::Last(count)
            );
            assert_eq!(
                link.selection(None, Some("t1")).unwrap(),
                SavedTranscriptSelection::Turn("t1")
            );
        }
    }

    #[test]
    fn rejects_ambiguous_routes_and_credentials() {
        let good = format!("http://localhost/?thread={MAIN}&focusTurn=one");
        for suffix in [
            "&focusTurn=two",
            "&side=bad",
            "&view=diff",
            "&token=sample",
            "#token=sample",
            "&diff=",
        ] {
            assert!(parse(&format!("{good}{suffix}")).is_none());
        }
        for url in [
            good.replace("localhost", "user:sample@localhost"),
            good.replace("http://", "file://"),
            format!("http://localhost/?side={SIDE}"),
            format!("http://localhost/?thread={MAIN}&thread={MAIN}"),
            good.replace("focusTurn=one", "focusTurn="),
            good.replace("focusTurn=one", "focusTurn=+%EF%BB%BF+"),
            good.replace(MAIN, "label"),
            format!("{good}&thread={MAIN}"),
            format!("{good}&side={MAIN}"),
            format!("{good}&side={SIDE}&side={SIDE}"),
        ] {
            assert!(parse(&url).is_none());
        }
    }
}
