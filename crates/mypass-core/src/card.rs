//! Payment card number and expiry helpers.

use zeroize::Zeroizing;

/// Removes ASCII spaces and dashes from a card number.
pub fn card_digits(raw: &str) -> Option<Zeroizing<String>> {
    let mut digits = Zeroizing::new(String::with_capacity(raw.len()));
    for byte in raw.bytes() {
        match byte {
            b'0'..=b'9' => digits.push(char::from(byte)),
            b' ' | b'-' => {}
            _ => return None,
        }
    }
    (!digits.is_empty()).then_some(digits)
}

/// Checks the Luhn checksum of a nonempty string of ASCII digits.
pub fn luhn_valid(digits: &str) -> bool {
    if digits.is_empty() {
        return false;
    }
    let mut remainder = 0;
    for (position, byte) in digits.bytes().rev().enumerate() {
        if !byte.is_ascii_digit() {
            return false;
        }
        let mut digit = byte - b'0';
        if position % 2 == 1 {
            digit *= 2;
            if digit > 9 {
                digit -= 9;
            }
        }
        remainder = (remainder + digit) % 10;
    }
    remainder == 0
}

pub fn is_plausible_card_number(digits: &str) -> bool {
    (12..=19).contains(&digits.len()) && luhn_valid(digits)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CardBrand {
    Amex,
    Visa,
    Mir,
    Mastercard,
    Discover,
    UnionPay,
    Diners,
    Jcb,
    Maestro,
}

impl CardBrand {
    pub fn name(self) -> &'static str {
        match self {
            Self::Amex => "American Express",
            Self::Visa => "Visa",
            Self::Mir => "Mir",
            Self::Mastercard => "Mastercard",
            Self::Discover => "Discover",
            Self::UnionPay => "UnionPay",
            Self::Diners => "Diners Club",
            Self::Jcb => "JCB",
            Self::Maestro => "Maestro",
        }
    }
}

/// Identifies the brand by prefix, independent of length and checksum validation.
pub fn card_brand(digits: &str) -> Option<CardBrand> {
    let prefix = |length| {
        let text = digits.get(..length)?;
        text.bytes()
            .all(|byte| byte.is_ascii_digit())
            .then_some(())?;
        text.parse::<u16>().ok()
    };
    let two = prefix(2);
    let three = prefix(3);
    let four = prefix(4);
    if matches!(two, Some(34 | 37)) {
        Some(CardBrand::Amex)
    } else if digits.get(..1) == Some("4") {
        Some(CardBrand::Visa)
    } else if matches!(four, Some(2200..=2204)) {
        Some(CardBrand::Mir)
    } else if matches!(two, Some(51..=55)) || matches!(four, Some(2221..=2720)) {
        Some(CardBrand::Mastercard)
    } else if four == Some(6011) || matches!(three, Some(644..=649)) || two == Some(65) {
        Some(CardBrand::Discover)
    } else if two == Some(62) {
        Some(CardBrand::UnionPay)
    } else if matches!(three, Some(300..=305)) || matches!(two, Some(36 | 38 | 39)) {
        Some(CardBrand::Diners)
    } else if matches!(four, Some(3528..=3589)) {
        Some(CardBrand::Jcb)
    } else if matches!(two, Some(50 | 56..=58 | 63 | 67)) {
        Some(CardBrand::Maestro)
    } else {
        None
    }
}

pub fn card_last4(digits: &str) -> &str {
    digits
        .char_indices()
        .rev()
        .nth(3)
        .and_then(|(start, _)| digits.get(start..))
        .unwrap_or(digits)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CardExpiry {
    pub month: u8,
    pub year: u16,
}

/// Parses a numeric expiry into month and full year, leaving free text unparsed.
pub fn parse_card_expiry(text: &str) -> Option<CardExpiry> {
    let text = Zeroizing::new(text.trim().replace(' ', ""));
    let (month, year) = match text.split_once(['/', '-', '.']) {
        Some((year, month)) if year.len() == 4 && !text.contains('.') => (month, year),
        Some(parts) => parts,
        // Compact MMYY and MMYYYY.
        None if text.len() == 4 || text.len() == 6 => (text.get(..2)?, text.get(2..)?),
        None => return None,
    };
    if !(1..=2).contains(&month.len())
        || !month
            .bytes()
            .chain(year.bytes())
            .all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    let month = month.parse().ok()?;
    let year = match year.len() {
        2 => 2000 + year.parse::<u16>().ok()?,
        4 => year.parse().ok()?,
        _ => return None,
    };
    ((1..=12).contains(&month) && (2000..=2099).contains(&year))
        .then_some(CardExpiry { month, year })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn card_digits_strips_spaces_and_dashes_only() {
        assert_eq!(
            card_digits("4242 4242-4242 4242")
                .as_deref()
                .map(String::as_str),
            Some("4242424242424242")
        );
        for bad in ["4242a", "", " - ", "4242\t4242", "４２４２"] {
            assert!(card_digits(bad).is_none(), "{bad:?}");
        }
    }
    #[test]
    fn plausible_needs_12_to_19_digits_and_luhn() {
        for ok in [
            "4242424242424242",
            "378282246310005",
            "5555555555554444",
            "2223003122003222",
            "000000000000",
            "0000000000000000000",
        ] {
            assert!(is_plausible_card_number(ok), "{ok}");
        }
        for bad in [
            "4242424242424241",
            "00000000000",
            "00000000000000000000",
            "4242 4242 4242 4242",
        ] {
            assert!(!is_plausible_card_number(bad), "{bad}");
        }
    }
    #[test]
    fn brand_follows_the_prefix_table() {
        use CardBrand::*;
        for (n, b) in [
            ("4242424242424242", Some(Visa)),
            ("5555555555554444", Some(Mastercard)),
            ("2223003122003222", Some(Mastercard)),
            ("378282246310005", Some(Amex)),
            ("6011111111111117", Some(Discover)),
            ("6500000000000002", Some(Discover)),
            ("3056930009020004", Some(Diners)),
            ("3566002020360505", Some(Jcb)),
            ("6200000000000005", Some(UnionPay)),
            ("2200000000000004", Some(Mir)),
            ("6759649826438453", Some(Maestro)),
            ("9000000000000008", None),
            ("000000000000", None),
        ] {
            assert_eq!(card_brand(n), b, "{n}");
        }
        assert_eq!(CardBrand::Amex.name(), "American Express");
        assert_eq!(CardBrand::Diners.name(), "Diners Club");
    }
    #[test]
    fn expiry_parses_the_common_shapes() {
        let e = |m, y| Some(CardExpiry { month: m, year: y });
        for (t, want) in [
            ("08/29", e(8, 2029)),
            ("8/29", e(8, 2029)),
            ("08/2029", e(8, 2029)),
            ("08-29", e(8, 2029)),
            ("08.29", e(8, 2029)),
            ("0829", e(8, 2029)),
            ("082029", e(8, 2029)),
            ("2029-08", e(8, 2029)),
            (" 08 / 29 ", e(8, 2029)),
            ("12/2099", e(12, 2099)),
        ] {
            assert_eq!(parse_card_expiry(t), want, "{t:?}");
        }
        for bad in [
            "13/29", "00/29", "08/9", "08/2100", "Aug 2029", "abc", "", "132029", "082100",
            "202908", "82029",
        ] {
            assert_eq!(parse_card_expiry(bad), None, "{bad:?}");
        }
    }
    #[test]
    fn last_four_is_the_tail() {
        assert_eq!(card_last4("4242424242421234"), "1234");
        assert_eq!(card_last4("12"), "12");
    }
}
