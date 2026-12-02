import { useable, type Detector } from "../evidence.ts"

export const detectJvm: Detector = async (evidence) => {
  const { reader } = evidence
  const directory = reader.service
  const maven = await reader.read(directory, "pom.xml", "Maven POM")
  const gradle = await reader.read(directory, "build.gradle", "Gradle build")
  const kotlinBuild = await reader.read(
    directory,
    "build.gradle.kts",
    "Gradle Kotlin build"
  )
  const settings = await reader.read(
    directory,
    "settings.gradle",
    "Gradle settings"
  )
  const kotlinSettings = await reader.read(
    directory,
    "settings.gradle.kts",
    "Gradle Kotlin settings"
  )
  const mavenUnix = await reader.read(directory, "mvnw", "Maven wrapper")
  const mavenWindows = await reader.read(directory, "mvnw.cmd", "Maven wrapper")
  const gradleUnix = await reader.read(directory, "gradlew", "Gradle wrapper")
  const gradleWindows = await reader.read(
    directory,
    "gradlew.bat",
    "Gradle wrapper"
  )
  if (useable(maven)) {
    evidence.technology(["Maven", "tooling"], maven)
    const wrapper = process.platform === "win32" ? mavenWindows : mavenUnix
    const executable = useable(wrapper)
      ? "./" + (process.platform === "win32" ? "mvnw.cmd" : "mvnw")
      : "mvn"
    for (const task of ["compile", "test"])
      evidence.suggested(maven, executable, [task], "maven")
  }
  for (const file of [gradle, kotlinBuild, settings, kotlinSettings]) {
    if (!useable(file)) continue
    evidence.technology(["Gradle", "tooling"], file)
    if (file === kotlinBuild || file === kotlinSettings)
      evidence.technology(["Kotlin DSL", "language", "kotlin-dsl"], file)
  }
  const build = useable(gradle) ? gradle : kotlinBuild
  if (useable(build)) {
    const wrapper = process.platform === "win32" ? gradleWindows : gradleUnix
    const executable = useable(wrapper)
      ? "./" + (process.platform === "win32" ? "gradlew.bat" : "gradlew")
      : "gradle"
    evidence.suggested(build, executable, ["build"], "gradle")
  }
}
