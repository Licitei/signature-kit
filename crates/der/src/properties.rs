use proptest::prelude::*;

use crate::fuzzing::{self, reencode};
use crate::tests::{der, written};
use crate::{
    Class, Form, Mode, Reader, Tag, Tlv, Writer, generalized_time, integer, oid, parse, utc_time,
};

#[derive(Clone, Debug, Eq, PartialEq)]
enum Node {
    Branch(Tag, Vec<Self>),
    Leaf(Tag, Vec<u8>),
}

fn other_class() -> impl Strategy<Value = Class> {
    prop_oneof![
        Just(Class::Application),
        Just(Class::Context),
        Just(Class::Private)
    ]
}

fn tag_number() -> impl Strategy<Value = u32> {
    prop_oneof![0_u32..64, 0_u32..=0x7fff_ffff]
}

fn primitive_tag() -> impl Strategy<Value = Tag> {
    prop_oneof![
        prop::sample::select(vec![1_u32, 2, 3, 4, 5, 6, 10, 12, 19, 22, 23, 24, 30])
            .prop_map(|number| Tag::new(Class::Universal, Form::Primitive, number)),
        (other_class(), tag_number()).prop_map(|(class, number)| Tag::new(
            class,
            Form::Primitive,
            number
        )),
    ]
}

fn constructed_tag() -> impl Strategy<Value = Tag> {
    prop_oneof![
        Just(Tag::SEQUENCE),
        Just(Tag::SET),
        (other_class(), tag_number()).prop_map(|(class, number)| Tag::new(
            class,
            Form::Constructed,
            number
        )),
    ]
}

fn tree() -> impl Strategy<Value = Node> {
    let leaf = (primitive_tag(), prop::collection::vec(any::<u8>(), 0..300))
        .prop_map(|(tag, content)| Node::Leaf(tag, content));
    leaf.prop_recursive(6, 96, 8, |inner| {
        (constructed_tag(), prop::collection::vec(inner, 0..8))
            .prop_map(|(tag, children)| Node::Branch(tag, children))
    })
}

fn write_node(writer: &mut Writer, node: &Node) {
    match node {
        Node::Leaf(tag, content) => writer.primitive(*tag, content),
        Node::Branch(tag, children) => writer.constructed(*tag, |inner| {
            for child in children {
                write_node(inner, child);
            }
        }),
    }
}

fn read_node(tlv: Tlv<'_>) -> Node {
    if tlv.form() == Form::Primitive {
        return Node::Leaf(tlv.tag(), tlv.content().to_vec());
    }
    let mut children = Reader::children(tlv).unwrap();
    let mut nodes = Vec::new();
    while let Some(child) = children.next().unwrap() {
        nodes.push(read_node(child));
    }
    Node::Branch(tlv.tag(), nodes)
}

fn signed(bytes: &[u8]) -> i128 {
    let negative = bytes.first().is_some_and(|byte| byte & 0x80 != 0);
    bytes
        .iter()
        .fold(if negative { -1 } else { 0 }, |value, byte| {
            value.wrapping_shl(8) | i128::from(*byte)
        })
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(400))]

    #[test]
    fn written_trees_reparse_and_reencode_identically(node in tree()) {
        let bytes = written(|writer| write_node(writer, &node));
        let tlv = parse(&bytes, Mode::Der).unwrap();
        prop_assert_eq!(&read_node(tlv), &node);
        prop_assert_eq!(&reencode(tlv).unwrap(), &bytes);
        let lenient = parse(&bytes, Mode::Ber).unwrap();
        prop_assert_eq!(lenient.raw(), bytes.as_slice());
        prop_assert_eq!(read_node(lenient), node);
        fuzzing::der(&bytes);
    }

    #[test]
    fn integers_round_trip(value in any::<u64>(), bytes in prop::collection::vec(any::<u8>(), 0..16)) {
        let encoded = written(|writer| writer.integer_u64(value));
        prop_assert_eq!(integer(der(&encoded)).unwrap().to_u64().unwrap(), value);
        let twos = written(|writer| writer.integer_bytes(&bytes));
        let decoded = integer(der(&twos)).unwrap();
        prop_assert_eq!(signed(decoded.bytes()), signed(&bytes));
        prop_assert_eq!(decoded.is_negative(), signed(&bytes) < 0);
    }

    #[test]
    fn object_identifiers_round_trip(
        root in 0_u64..=2,
        second in any::<u64>(),
        rest in prop::collection::vec(any::<u64>(), 0..8),
    ) {
        let second_arc = if root < 2 { second.rem_euclid(40) } else { second.saturating_sub(80) };
        let mut text = format!("{root}.{second_arc}");
        for arc in &rest {
            text.push('.');
            text.push_str(&arc.to_string());
        }
        let encoded = written(|writer| writer.oid_str(&text).unwrap());
        prop_assert_eq!(oid(der(&encoded)).unwrap().to_string(), text);
    }

    #[test]
    fn times_round_trip(
        seconds in -62_167_219_200_i64..=253_402_300_799,
        millis in 0_u16..1000,
        utc_seconds in -631_152_000_i64..=2_524_607_999,
    ) {
        let general = written(|writer| writer.generalized_time(seconds, millis).unwrap());
        let decoded = generalized_time(der(&general)).unwrap();
        prop_assert_eq!((decoded.seconds, decoded.millis), (seconds, millis));
        let utc = written(|writer| writer.utc_time(utc_seconds).unwrap());
        prop_assert_eq!(utc_time(der(&utc)).unwrap(), utc_seconds);
    }

    #[test]
    fn arbitrary_bytes_never_panic(bytes in prop::collection::vec(any::<u8>(), 0..512)) {
        fuzzing::der(&bytes);
        if let Ok(tlv) = parse(&bytes, Mode::Der) {
            prop_assert_eq!(reencode(tlv).unwrap(), bytes);
        }
    }
}
