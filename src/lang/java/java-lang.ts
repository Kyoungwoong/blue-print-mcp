// Public top-level types of java.lang, which every Java file imports implicitly.
// Baseline: JDK 21 (ADR-0004 asks to record the JDK version the list follows). Nested types
// (Character.UnicodeBlock, Thread.State, ...) are reached through their outer type.
export const JAVA_LANG_BASELINE = "JDK 21";

export const JAVA_LANG_TYPES: ReadonlySet<string> = new Set([
  // classes and interfaces
  "Appendable", "AutoCloseable", "Boolean", "Byte", "CharSequence", "Character", "Class", "ClassLoader",
  "ClassValue", "Cloneable", "Comparable", "Deprecated", "Double", "Enum", "Float", "FunctionalInterface",
  "InheritableThreadLocal", "Integer", "Iterable", "Long", "Math", "Module", "ModuleLayer", "Number",
  "Object", "Override", "Package", "Process", "ProcessBuilder", "ProcessHandle", "Readable", "Record",
  "Runnable", "Runtime", "RuntimeException", "SafeVarargs", "SecurityManager", "Short", "StackTraceElement",
  "StackWalker", "StrictMath", "String", "StringBuffer", "StringBuilder", "SuppressWarnings", "System",
  "Thread", "ThreadGroup", "ThreadLocal", "Throwable", "Void",
  // exceptions
  "ArithmeticException", "ArrayIndexOutOfBoundsException", "ArrayStoreException", "ClassCastException",
  "ClassNotFoundException", "CloneNotSupportedException", "EnumConstantNotPresentException", "Exception",
  "IllegalAccessException", "IllegalArgumentException", "IllegalCallerException", "IllegalMonitorStateException",
  "IllegalStateException", "IllegalThreadStateException", "IndexOutOfBoundsException", "InstantiationException",
  "InterruptedException", "LayerInstantiationException", "MatchException", "NegativeArraySizeException",
  "NoSuchFieldException", "NoSuchMethodException", "NullPointerException", "NumberFormatException",
  "ReflectiveOperationException", "SecurityException", "StringIndexOutOfBoundsException",
  "TypeNotPresentException", "UnsupportedOperationException", "WrongThreadException",
  // errors
  "AbstractMethodError", "AssertionError", "BootstrapMethodError", "ClassCircularityError", "ClassFormatError",
  "Error", "ExceptionInInitializerError", "IllegalAccessError", "IncompatibleClassChangeError",
  "InstantiationError", "InternalError", "LinkageError", "NoClassDefFoundError", "NoSuchFieldError",
  "NoSuchMethodError", "OutOfMemoryError", "StackOverflowError", "ThreadDeath", "UnknownError",
  "UnsatisfiedLinkError", "UnsupportedClassVersionError", "VerifyError", "VirtualMachineError",
]);
