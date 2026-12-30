use std::num::NonZeroUsize;

use codex_protocol::ThreadId;
use codex_tui::SavedTranscriptSelection;
use url::Url;

pub(super) struct SessionLink {
    pub(super) main: ThreadId,
    pub(super) side: Option<ThreadId>,
    turn: Option<String>,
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

fn parse(text: &str) -> Option<SessionLink> {
    let (scheme, _) = text.split_once("://")?;
    if !(scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
        || text.contains(['#', '\\'])
        || text.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return None;
    }
    let url = Url::parse(text).ok()?;
    if !url.username().is_empty() || url.password().is_some() {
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
    if side == Some(main)
        || turn.as_deref().is_some_and(|id| {
            id.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
                .is_empty()
        })
    {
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
