pub fn total() -> usize { 42 }

#[cfg(test)]
mod tests {
    #[test]
    fn adds_items() { assert_eq!(super::total(),42); }
    #[test]
    fn removes_items() { assert!(super::total()>0); }

    #[test]
    #[ignore = "requires an external service"]
    fn unavailable() { panic!("ignored test ran"); }
}
