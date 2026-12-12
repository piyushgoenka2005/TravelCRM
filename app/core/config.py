from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Application settings loaded from environment variables."""

    app_name: str = "Flight Meta-Search & Price Watch"
    app_env: str = "development"
    debug: bool = True
    database_url: str = "postgresql+asyncpg://travelcrm:travelcrm_dev_password@localhost:5432/travelcrm"
    redis_url: str = "redis://localhost:6379/0"
    cors_origins: list[str] = ["http://localhost:5173"]

    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")


settings = Settings()
