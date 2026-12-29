use codex_protocol::ThreadId;
use url::Url;

pub(super) struct TurnLink {
    pub(super) main: ThreadId,
    pub(super) side: Option<ThreadId>,
    pub(super) turn: String,
}

fn session_id(value: &str) -> Option<ThreadId> {
    let id = ThreadId::from_string(value).ok()?;
    id.to_string().eq_ignore_ascii_case(value).then_some(id)
}

pub(super) fn parse(text: &str) -> Option<TurnLink> {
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
    let turn = turn?;
    if side == Some(main)
        || turn
            .trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
            .is_empty()
    {
        return None;
    }
    Some(TurnLink { main, side, turn })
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
            assert_eq!(link.turn, "turn 04/notes?tag=one&next#read+λ");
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
            good.replace("&focusTurn=one", ""),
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
