fn main() {
    veditor::app::run_paths(std::env::args_os().skip(1).map(Into::into).collect());
}
