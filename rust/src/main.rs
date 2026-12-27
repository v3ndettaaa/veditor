fn main() {
    veditor::app::run(std::env::args_os().nth(1).map(Into::into));
}
